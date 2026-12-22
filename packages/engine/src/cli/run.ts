import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { Effect } from 'effect'
import { checkSuite } from '../definition/cases.ts'
import type { Deployment } from '../definition/validate.ts'
import { administer } from './administration.ts'
import { submitQuestion } from './answer.ts'
import { applyDefinition } from './apply.ts'
import { showApproval } from './approval.ts'
import { cancelTask } from './cancel.ts'
import { parse, release } from './commands.ts'
import { sendMessage } from './comment.ts'
import { createTask } from './create.ts'
import { decide } from './decision.ts'
import { doctor, type MachineFacts } from './doctor.ts'
import { downloadFile } from './download.ts'
import { init } from './init.ts'
import { listTasks } from './list.ts'
import { raiseTask } from './raise.ts'
import { recoverExecution } from './recovery.ts'
import {
  jsonLine,
  renderCase,
  renderer,
  renderHelp,
  renderProblem,
  type Terminal,
} from './render.ts'
import { retryTask } from './retry.ts'
import { setSecret } from './secret.ts'
import { showTask } from './show.ts'
import { signalTask } from './signal.ts'
import { tailTask } from './tail.ts'
import { checkLocal, reportValidation, SecretListingError } from './validate.ts'
import { verifyTask } from './verify.ts'
import { waitForTask } from './wait.ts'
import { walkQuestions } from './walk.ts'

export interface CliIo extends Terminal {
  machine?: () => Promise<MachineFacts>
  env?: NodeJS.ProcessEnv
  stdin?: Readable
  dataDir?: () => string
  workingTools?: Deployment['workingTools']
  stdout: (line: string) => void
  stderr: (line: string) => void
  readLine?: (signal: AbortSignal) => Promise<string | undefined>
  writeBytes?: (chunk: Uint8Array) => Promise<void>
  progress?: (line: string) => void
  loadPostgres?: () => Promise<void>
  foreground?: () => Promise<void>
  errorTty?: boolean
  errorColumns?: number
  signal?: AbortSignal
}

async function definitionRoot(top: string) {
  for (let root = top; ; root = dirname(root)) {
    try {
      await lstat(join(root, '.git'))
      return root
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (dirname(root) === root) return top
  }
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const parsed = parse(argv, io.tty)
  const {
    name,
    flags,
    dir,
    error,
    help,
    showHelp,
    id,
    stage,
    timeout,
    comment,
    project,
    submission,
    walk,
  } = parsed
  const json = flags.has('--json')
  const noColor = io.noColor || flags.has('--no-color')
  const out = renderer({ ...io, noColor })
  const err = renderer({
    ...io,
    noColor,
    tty: io.errorTty ?? io.tty,
    columns: io.errorColumns ?? io.columns,
  })
  function usage(error: string) {
    if (json)
      (name === 'tail' ? io.stderr : io.stdout)(
        jsonLine({
          id: name === 'comment' || name === 'redirect' ? id : undefined,
          error: { code: 'usage', message: error },
          usage: help.usage,
          example: help.examples[0],
        }),
      )
    else
      io.stderr(
        `${err.error} ${error}\n  Usage: ${err.command(help.usage)}\n  Example: ${err.command(help.examples[0] ?? help.usage)}\n  [usage]`,
      )
    return name === 'wait' ? 1 : 2
  }
  if (error) return usage(error)
  if (flags.has('--version')) {
    io.stdout(json ? jsonLine(release) : `${release.name} ${release.version}`)
    return 0
  }
  if (parsed.local) {
    const { up } = await import('./up.ts')
    return up(parsed, io, out, err)
  }
  if (!showHelp && name === 'doctor') return doctor(io, json)
  if (!showHelp && name === 'init' && dir !== undefined)
    return init(dir, io, json, out)
  if (!showHelp && parsed.creation)
    return createTask(parsed.creation, parsed, io, out, err, usage)
  if (!showHelp && id !== undefined && name === 'tail')
    return tailTask(id, parsed, io, out, err)
  if (!showHelp && id !== undefined && name === 'download')
    return downloadFile(id, parsed, io, out, err)
  if (!showHelp && id !== undefined && parsed.approval)
    return showApproval(id, parsed.approval, io, json, out, err)
  if (!showHelp && id !== undefined && parsed.gate) {
    if (!parsed.digest && (json || io.ci || !io.tty || !io.readLine))
      return usage(
        'Without a prompt, provide --digest from task approval show.',
      )
    return decide(id, parsed.gate, parsed, io, out, err)
  }
  if (!showHelp && id !== undefined && (name === 'show' || name === 'files'))
    return showTask(
      id,
      { stage, verbose: flags.has('--verbose'), command: name },
      io,
      json,
      out,
      err,
    )
  if (
    !showHelp &&
    id !== undefined &&
    (name === 'comment' || name === 'redirect')
  )
    return sendMessage(name, id, parsed, io, json, out, err, usage)
  if (!showHelp && id !== undefined && name === 'recovery')
    return recoverExecution(id, parsed, io, out, err)
  if (!showHelp && id !== undefined && name === 'retry')
    return retryTask(id, parsed, io, out, err, usage)
  if (!showHelp && id !== undefined && parsed.duration !== undefined)
    return raiseTask(id, parsed.duration, parsed, io, out, err)
  if (!showHelp && id !== undefined && name === 'cancel') {
    const yes = flags.has('--yes')
    if (!yes && (json || io.ci || !io.tty || !io.readLine))
      return usage('Cancellation requires --yes without an interactive prompt.')
    return cancelTask(id, comment, yes, io, json, out, err)
  }
  if (!showHelp && id !== undefined && name === 'verify')
    return verifyTask(id, parsed.head, io, json, out, err)
  if (!showHelp && id !== undefined && parsed.report)
    return signalTask(id, parsed.report, io, json, out, err, usage)
  if (!showHelp && id !== undefined && parsed.change)
    return administer(id, parsed.change, io, json, out, err)
  if (!showHelp && id !== undefined)
    return waitForTask(id, timeout, io, json, out, err)
  if (!showHelp && walk) {
    const input = io.stdin ?? process.stdin
    if (json || io.ci || !io.tty || !('isTTY' in input && input.isTTY))
      return usage(
        'Provide a question number and answer outside an interactive terminal.',
      )
    return walkQuestions(walk, input, io, out, err, usage)
  }
  if (!showHelp && name === 'list')
    return listTasks(parsed.filters, io, json, out, err)
  if (!showHelp && parsed.secretName)
    return setSecret(parsed.secretName, io, json, out, err, usage)
  if (!showHelp && submission)
    return (await submitQuestion(submission, io, json, out, err, usage)).status
  if (showHelp || dir === undefined) {
    io.stdout(json ? jsonLine(help) : renderHelp(help, out))
    return 0
  }
  const { signal } = io
  const interruptionStatus = () => (signal?.reason === 'SIGTERM' ? 143 : 130)
  function readFailure(error: unknown, stopped = false) {
    if (name === 'apply' && (stopped || signal?.aborted)) {
      const fault = { code: 'interrupted', message: 'Apply interrupted.' }
      if (json) io.stdout(jsonLine({ error: fault }))
      else io.stderr(`${err.error} ${fault.message} [${fault.code}]`)
      return interruptionStatus()
    }
    const message = error instanceof Error ? error.message : String(error)
    if (json)
      io.stdout(
        jsonLine({
          ok: false,
          complete: false,
          problems: [],
          ...(name === 'test'
            ? { cases: [] }
            : { counts: { errors: 0, warnings: 0, unchecked: 0 } }),
          code: 'failed',
          error: message,
          interrupted: stopped || undefined,
        }),
      )
    else if (stopped)
      io.stderr(
        `${err.error} Definition ${name === 'validate' ? 'validation' : name} interrupted [failed]`,
      )
    else if (error instanceof SecretListingError)
      io.stderr(`${err.error} ${message} [failed]`)
    else
      io.stderr(
        `${err.error} Cannot read definition. Check the directory.\n${err.quote(message)}\n  [failed]`,
      )
    return stopped ? interruptionStatus() : 1
  }
  if (signal?.aborted) return readFailure('interrupted', true)
  let checked: Effect.Success<ReturnType<typeof checkSuite>>
  try {
    const top = await realpath(dir)
    const root = await definitionRoot(top)
    if (name === 'validate' || name === 'apply') {
      const result = await checkLocal(top, root, name, io)
      if (signal?.aborted) return readFailure('interrupted', true)
      if (name === 'apply' && result.definition)
        return applyDefinition(result, project, io, json, out, err)
      return reportValidation(result, flags, io, out)
    }
    checked = await Effect.runPromise(checkSuite(top, { root }))
  } catch (error) {
    return readFailure(error)
  }
  const { suite, problems } = checked
  if (suite && signal?.aborted) return readFailure('interrupted', true)
  if (!json && problems.length) {
    if (io.tty) io.stdout('Definition diagnostics:')
    for (const p of problems)
      io.stdout(io.tty ? out.quote(renderProblem(p)) : renderProblem(p))
  }
  if (!suite) {
    if (json)
      io.stdout(
        jsonLine({
          ok: false,
          complete: false,
          code: 'failed',
          problems,
          cases: [],
        }),
      )
    return 1
  }
  const interrupted = Effect.callback<'interrupted'>((resume) => {
    const stop = () => resume(Effect.succeed('interrupted'))
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop)
    return Effect.sync(() => signal?.removeEventListener('abort', stop))
  })
  const { runSuite } = await import('../cases/suite.ts')
  const result = await Effect.runPromise(runSuite(suite, interrupted))
  const stopped = result.interrupted
  if (!json && !result.complete) {
    const reason = result.error.split('\n', 1)[0] ?? ''
    io.stderr(
      stopped
        ? `${err.error} incomplete suite: interrupted [failed]`
        : `${err.error} Incomplete suite\n${err.quote(reason)}\n  [failed]`,
    )
  }
  const passed = result.cases.filter((c) => !c.problems.length).length
  const total = suite.cases.length
  const ok = result.complete && passed === total
  if (json)
    io.stdout(
      jsonLine({
        ok,
        code: ok ? undefined : 'failed',
        problems,
        ...result,
        passed,
        total,
      }),
    )
  else {
    for (const c of result.cases) {
      if (io.tty)
        io.stdout(`${c.problems.length ? out.error : out.success} Case`)
      for (const line of renderCase(c))
        io.stdout(io.tty ? out.quote(line) : line)
    }
    io.stdout(`${passed} of ${total} passed`)
  }
  return stopped ? interruptionStatus() : ok ? 0 : 1
}
