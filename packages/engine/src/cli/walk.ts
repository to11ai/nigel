import { on, once } from 'node:events'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Effect, Exit } from 'effect'
import { startProcess } from '../sandbox/process-guard.mjs'
import { defaults } from '../store/defaults.ts'
import { submitQuestion } from './answer.ts'
import { configuredClient, reportReadFailure } from './client.ts'
import { type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { actions, explanation, renderAction, snapshot } from './show.ts'

type Style = ReturnType<typeof renderer>

// Why not readline: it submits a final fragment on EOF without Enter.
export async function* completeLines(input: Readable, signal?: AbortSignal) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  try {
    for await (const [chunk] of on(input, 'data', {
      signal,
      close: ['end', 'close'],
    })) {
      const lines = (pending + decoder.write(chunk)).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) yield line.replace(/\r$/u, '')
    }
  } finally {
    input.pause()
  }
}

export async function edit({ env = {}, signal }: CliIo) {
  const editor = env.VISUAL || env.EDITOR
  if (!editor) return { error: 'Set VISUAL or EDITOR to an executable.' }
  await using dir = await mkdtempDisposable(join(tmpdir(), 'nigel-'))
  const path = join(dir.path, 'answer.txt')
  await writeFile(path, '', { mode: 0o600 })
  signal?.throwIfAborted()
  const variables: Record<string, string> = {}
  for (const key of [
    'PATH',
    'HOME',
    'TERM',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'USER',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
  ]) {
    if (env[key] !== undefined) variables[key] = env[key]
  }
  const child = startProcess([editor, path], variables, { stdio: 'inherit' })
  let escalation: NodeJS.Timeout | undefined
  const stop = () => {
    // Why give the editor time: it may need to restore the terminal before exiting.
    if (child.kill('SIGTERM'))
      escalation = setTimeout(
        () => child.kill('SIGKILL'),
        defaults.local.killDelayMs,
      )
  }
  signal?.addEventListener('abort', stop)
  try {
    const [code, killedBy] = await once(child, 'close')
    // The terminal can interrupt the editor before the CLI sees the signal.
    if (killedBy === 'SIGINT' || code === 130) return 130
    if (killedBy === 'SIGTERM' || code === 143) return 143
    if (code !== 0)
      return {
        error: killedBy
          ? `Editor stopped by ${killedBy}.`
          : `Editor exited with status ${code}.`,
      }
    signal?.throwIfAborted()
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await readFile(path, { signal }),
      )
    } catch {
      return { error: 'Cannot read the draft as UTF-8.' }
    }
  } finally {
    clearTimeout(escalation)
    signal?.removeEventListener('abort', stop)
  }
}

export async function walkQuestions(
  reference: string,
  input: Readable,
  io: CliIo,
  out: Style,
  err: Style,
  usage: (message: string) => number,
) {
  const { signal } = io
  let answered = 0
  let skipped = 0
  const counts = () => `Answered: ${answered}, skipped: ${skipped}`
  function stopped(id: string, uncertain = false, editorStatus?: number) {
    const status = signal?.aborted
      ? signal.reason === 'SIGTERM'
        ? 143
        : 130
      : (editorStatus ?? 1)
    const target = /^[a-zA-Z0-9_][a-zA-Z0-9_.#-]*$/u.test(id) ? id : '<id>'
    const lines = [`\n${status === 1 ? 'Stopped' : 'Interrupted'}. ${counts()}`]
    if (uncertain)
      lines.push(
        `  Inspect first: ${err.command(`nigel task show ${target} --verbose`)}`,
      )
    lines.push(`  Continue: ${err.command(`nigel task answer ${target}`)}`)
    io.stderr(lines.join('\n'))
    return status
  }
  async function read(id: string) {
    if (signal?.aborted) return
    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const client = yield* configuredClient(io.env ?? {})
        return yield* snapshot(client, id)
      }),
      { signal },
    )
    if (signal?.aborted) return
    if (Exit.isSuccess(result)) return result.value
    reportReadFailure(
      result.cause,
      io,
      false,
      err,
      'Task inspection interrupted.',
    )
  }
  const first = await read(reference)
  if (!first) return stopped(reference)
  const { id } = first
  const opening = new Set(
    first.questions.map((q) => q.number).sort((a, b) => a - b),
  )
  const lines = completeLines(input, signal)
  let refused = false
  try {
    let position = 0
    questions: for (const question of opening) {
      const task = position++ === 0 ? first : await read(id)
      if (!task) return stopped(id)
      if (task.state === 'finished' || task.state === 'cancelled') break
      const current = task.questions.find((q) => q.number === question)
      if (!current) continue
      io.stdout(
        [
          `\n${out.heading(`Agent question ${question}`)} ${out.dim(`(${position} of ${opening.size})`)}`,
          out.quoteLines(current.text || '(removed)'),
          '',
          '  /edit for longer text. /skip closes without answering. /later leaves open.',
          '  Double the slash to answer with a command literally.',
        ].join('\n'),
      )
      while (true) {
        io.stdout(out.command('? Answer:'))
        const line = await lines.next().catch(() => undefined)
        if (signal?.aborted || !line || line.done) return stopped(id)
        if (!line.value.trim()) continue
        if (line.value === '/later') break
        let text = line.value === '/skip' ? undefined : line.value
        if (text === '/edit') {
          input.pause()
          const draft = await edit(io).catch(() => ({
            error: 'Cannot open the editor or its temporary file.',
          }))
          if (typeof draft === 'number') return stopped(id, false, draft)
          if (signal?.aborted) return stopped(id)
          input.resume()
          if (typeof draft !== 'string') {
            io.stderr(`${err.attention} ${draft.error} No answer sent.`)
            continue
          }
          text = draft
          if (!text.trim()) continue
        } else if (text === '//edit' || text === '//skip' || text === '//later')
          text = text.slice(1)
        const { status, code } = await submitQuestion(
          { id, question, text, bodyFile: undefined },
          io,
          false,
          out,
          err,
          usage,
        )
        if (code === 'not_open' || code === 'task_ended') {
          refused = true
          if (code === 'task_ended') break questions
          break
        }
        if (status) return stopped(id, code === 'outcome_unknown')
        if (text === undefined) skipped++
        else answered++
        break
      }
    }
  } finally {
    await lines.return()
  }
  const last = await read(id)
  if (!last) return stopped(id)
  const remaining = last.questions.filter((q) => opening.has(q.number)).length
  const next = actions(last)
  if (!next.some((action) => action.includes('nigel task ')))
    next.push(`nigel task show ${id}`)
  io.stdout(
    [
      `\n${counts()}`,
      `Remaining: ${remaining}, new: ${last.questions.length - remaining}`,
      `Task: ${last.state}`,
      ...(last.reason
        ? [`${out.attention} ${summary(explanation(last.reason))}`]
        : []),
      ...next.map((action) => renderAction(action, out)),
    ].join('\n'),
  )
  return refused ? 1 : 0
}
