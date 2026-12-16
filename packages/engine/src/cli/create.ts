import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { Cause, Effect, Exit, Option } from 'effect'
import type { InputFile } from '../api/client.ts'
import { fileNamePattern } from '../definition/forms.ts'
import { readYaml } from '../definition/yaml.ts'
import { defaults } from '../store/defaults.ts'
import { isId } from '../store/ids.ts'
import { editBody, readBody } from './body.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { tailTask } from './tail.ts'
import { completeLines } from './walk.ts'

type Style = ReturnType<typeof renderer>
type Parsed = ReturnType<typeof parse>

const refusals = new Map([
  [
    'creation_conflict',
    'This reference already created a task with different input. Check the original input.',
  ],
  [
    'creation_input_removed',
    'The original input was removed. Inspect the existing task.',
  ],
  ['not_found', 'Project not found. Check the project id or name.'],
  ['invalid_input', 'Creation refused. Check the task input.'],
  ['body_too_large', 'Shorten the task input.'],
  ['possible_secret', 'Remove possible secrets from the task input.'],
  ['secret_in_input', 'Remove secrets from the task input.'],
  [
    'masking_unavailable',
    'Masking is unavailable. Check the server configuration.',
  ],
])

async function localName(signal?: AbortSignal) {
  const path = '.nigel/project.yaml'
  const text = await readFile(path, { encoding: 'utf8', signal }).catch(
    () => undefined,
  )
  if (!text) return
  const { value, problems } = readYaml(path, text)
  if (
    !problems.length &&
    value &&
    typeof value === 'object' &&
    'name' in value &&
    typeof value.name === 'string' &&
    fileNamePattern.test(value.name)
  )
    return value.name
}

function validProject(value: string) {
  return fileNamePattern.test(value) || isId('prj', value)
}

export async function createTask(
  input: NonNullable<Parsed['creation']>,
  parsed: Parsed,
  io: CliIo,
  out: Style,
  err: Style,
  usage: (message: string) => number,
) {
  const json = parsed.flags.has('--json')
  const { signal = new AbortController().signal } = io
  const { stdin, readLine } = io
  const terminal = stdin && 'isTTY' in stdin && stdin.isTTY ? stdin : undefined
  const { bodyFile, start, labels, needs, creationRef = randomUUID() } = input
  let { project, title, body } = input
  const limits = defaults.newTask
  if (project && !validProject(project))
    return usage('Expected a project id or name.')
  if (title && Buffer.byteLength(title) > limits.titleBytes)
    return usage('Title too long.')
  if (
    labels.length > limits.labels ||
    labels.some((label) => Buffer.byteLength(label) > limits.labelBytes)
  )
    return usage('Too many labels or a label is too long.')
  if (needs.length > limits.needs) return usage('Too many dependencies.')
  if (
    (!project || !title) &&
    (json || io.ci || !io.tty || (!terminal && !readLine))
  )
    return usage(
      'Provide --project and --title outside an interactive terminal.',
    )
  const fail = (
    error: { code: string; message: string; field?: string | undefined },
    status = 1,
  ) => {
    if (json) io.stdout(jsonLine({ error }))
    else
      io.stderr(
        `${err.error} ${error.message}${error.field ? `\n  Field:\n${err.quote(error.field)}` : ''}\n  [${error.code}]`,
      )
    return status
  }
  const stopped = () =>
    signal?.aborted
      ? fail(
          {
            code: 'interrupted',
            message: 'Creation interrupted. No change sent.',
          },
          signal.reason === 'SIGTERM' ? 143 : 130,
        )
      : fail({
          code: 'declined',
          message: 'Creation declined. No change sent.',
        })
  if (signal?.aborted) return stopped()
  const files: InputFile[] = []
  for (const { path, source } of input.files) {
    const info = await stat(source).catch(() => undefined)
    if (signal.aborted) return stopped()
    if (!info?.isFile() || info.size > defaults.tools.fileBytes)
      return fail({
        code: 'invalid_input',
        message:
          'Check that each --file source is a regular file within the size limit.',
      })
    files.push({
      path,
      size: info.size,
      bytes: {
        async *[Symbol.asyncIterator]() {
          yield* createReadStream(source, { signal })
        },
      },
    })
  }
  if (bodyFile) {
    try {
      body = await readBody(bodyFile, io)
    } catch {
      if (signal?.aborted) return stopped()
      return fail({
        code: 'failed',
        message: 'Cannot read description. Check the path and UTF-8 encoding.',
      })
    }
  }
  if (
    body &&
    (body.includes('\0') || Buffer.byteLength(body) > limits.bodyBytes)
  )
    return usage('Invalid or oversized description.')
  const namedNeeds = needs.some((need) => need.includes('#'))
  if (namedNeeds && !json)
    io.stderr(
      `${err.attention} Use stable task ids for --needs to recover after a project rename. A name can point to a different task.`,
    )
  if (!project || !title) {
    await using lines = terminal && completeLines(terminal, signal)
    const prompt = async (label: string) => {
      if (signal.aborted) return stopped()
      io.stdout(`${out.command('?')} ${label}`)
      try {
        const line = lines
          ? (await lines.next()).value
          : await readLine?.(signal)
        return signal.aborted || line === undefined ? stopped() : line
      } catch {
        if (signal.aborted) return stopped()
        return fail({
          code: 'failed',
          message: 'Cannot read input. No change sent.',
        })
      }
    }
    if (!project) {
      const name = await localName(signal)
      const line = await prompt(name ? `Project (${name}):` : 'Project:')
      if (typeof line === 'number') return line
      project = line.trim() || name
      if (!project || !validProject(project))
        return usage('Expected a project id or name.')
    }
    if (!title) {
      const line = await prompt('Title:')
      if (typeof line === 'number') return line
      title = line
      if (
        !title.trim() ||
        title.includes('\0') ||
        Buffer.byteLength(title) > limits.titleBytes
      )
        return usage('Expected a nonblank title within the size limit.')
    }
    if (body === undefined) {
      const line = await prompt(
        'Description (optional, /edit for longer text):',
      )
      if (typeof line === 'number') return line
      body = line
      if (body === '/edit') {
        terminal?.pause()
        const draft = await editBody(io, 'description').catch(() => ({
          message: 'Cannot open the editor or its temporary file.',
        }))
        if (signal?.aborted) return stopped()
        if (typeof draft === 'number')
          return fail(
            {
              code: 'interrupted',
              message: 'Editor interrupted. No change sent.',
            },
            draft,
          )
        if (typeof draft !== 'string')
          return fail({ code: 'failed', message: draft.message })
        terminal?.resume()
        body = draft
      }
      if (body.includes('\0') || Buffer.byteLength(body) > limits.bodyBytes)
        return usage('Invalid or oversized description.')
    }
    io.stdout(`Task title:\n${out.quoteLines(title)}`)
    if (body) io.stdout(`Description:\n${out.quoteLines(body)}`)
    if (start) io.stdout(`  Start: ${start}`)
    for (const { path, source } of input.files)
      io.stdout(`File:\n${out.quoteLines(`${path}=${source}`)}`)
    for (const label of labels) io.stdout(`Label:\n${out.quoteLines(label)}`)
    for (const need of needs) io.stdout(`  Needs: ${summary(need)}`)
    for (;;) {
      const line = await prompt(`Create task in ${project}? (Y/n)`)
      if (typeof line === 'number') return line
      const answer = line.trim().toLowerCase()
      if (answer === 'n' || answer === 'no') return stopped()
      if (answer === '' || answer === 'y' || answer === 'yes') break
    }
  }
  const byId = isId('prj', project)
  const recovery = ['Creation unconfirmed.']
  if (!byId)
    recovery.push(
      'Do not resend by name. Establish the original project id first.',
    )
  if (namedNeeds)
    recovery.push(
      'Use the original task ids for --needs instead of project#number. Do not retry if you cannot establish those ids.',
    )
  recovery.push(
    `To recover, repeat the same input with --project ${byId ? project : '<id>'} --creation-ref ${creationRef}.`,
  )
  const uncertain = {
    code: 'outcome_unknown',
    creationRef,
    message: recovery.join(' '),
  }
  let dispatched = false
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* client
        .createTask(
          {
            project,
            title,
            creationRef,
            files,
            ...(body !== undefined && { body }),
            ...(start && { start }),
            ...(labels.length && { labels }),
            ...(needs.length && { needs }),
          },
          () => {
            dispatched = true
          },
        )
        .pipe(
          Effect.mapError((fault) => {
            if (fault._tag === 'OutcomeUnknownError') return uncertain
            if (fault._tag === 'IntegrityError')
              return { code: 'invalid_input', message: fault.message }
            if (fault._tag === 'ApiError') {
              const { code, field } = fault.error
              const message = refusals.get(code)
              if (message)
                return { code, message, field: field && client.redact(field) }
            }
            return readFault(fault)
          }),
        )
    }),
    { signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      dispatched
        ? uncertain
        : stopped
          ? {
              code: 'interrupted',
              message: 'Creation interrupted. No change sent.',
            }
          : { code: 'failed', message: 'Cannot prepare task.' },
    )
    return fail(error, stopped ? (signal?.reason === 'SIGTERM' ? 143 : 130) : 1)
  }
  const reply = result.value
  if (!isId('tsk', reply.id)) return fail(uncertain)
  if (json) io.stdout(jsonLine(reply))
  else {
    const reference = byId ? reply.id : `${summary(project)}#${reply.number}`
    io.stdout(
      `${out.success} ${reply.replayed ? 'Already created' : 'Created'} ${out.command(reference)}`,
    )
    if (reply.masking) io.stdout(out.masked(reply.masking.replacements))
    if (parsed.flags.has('--follow'))
      return tailTask(reply.id, parsed, io, out, err)
    io.stdout(`  ${out.command(`nigel task tail ${reply.id} -f`)}`)
  }
  return 0
}
