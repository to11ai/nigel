import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { runSuite } from '../cases/suite.ts'
import { checkSuite } from '../definition/cases.ts'
import { jsonLine, renderCase, renderProblem, summary } from './render.ts'

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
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
  const json = argv.includes('--json')
  const args = argv.filter((arg) => arg !== '--json')
  const [command, dir] = args
  if (
    command !== 'test' ||
    !dir ||
    dir.startsWith('-') ||
    args.length !== 2 ||
    argv.length > 3
  ) {
    const message = 'usage: nigel test <dir> [--json]'
    io.stderr(message)
    if (json) io.stdout(jsonLine({ error: { code: 'usage', message } }))
    return 2
  }
  let checked: Effect.Success<ReturnType<typeof checkSuite>>
  try {
    const top = await realpath(dir)
    const root = await definitionRoot(top)
    checked = await Effect.runPromise(checkSuite(top, { root }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr(summary(`error: ${message}`))
    if (json)
      io.stdout(
        jsonLine({
          ok: false,
          complete: false,
          problems: [],
          cases: [],
          error: message,
        }),
      )
    return 1
  }
  const { suite, problems } = checked
  if (!json) for (const p of problems) io.stdout(renderProblem(p))
  if (!suite) {
    if (json)
      io.stdout(jsonLine({ ok: false, complete: false, problems, cases: [] }))
    return 1
  }
  const { signal } = io
  const interrupted = Effect.callback<'interrupted'>((resume) => {
    const stop = () => resume(Effect.succeed('interrupted'))
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop)
    return Effect.sync(() => signal?.removeEventListener('abort', stop))
  })
  const result = await Effect.runPromise(runSuite(suite, interrupted))
  if (!result.complete)
    io.stderr(summary(`error: incomplete suite: ${result.error}`))
  const passed = result.cases.filter((c) => !c.problems.length).length
  const total = suite.cases.length
  const ok = result.complete && passed === total
  if (json) io.stdout(jsonLine({ ok, problems, ...result, passed, total }))
  else {
    for (const c of result.cases)
      for (const line of renderCase(c)) io.stdout(line)
    io.stdout(`${passed} of ${total} passed`)
  }
  return ok ? 0 : 1
}
