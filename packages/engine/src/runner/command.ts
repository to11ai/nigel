import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Result,
  Scope,
  Stream,
} from 'effect'
import type { Sandbox } from '../sandbox/types.ts'
import { defaults } from '../store/defaults.ts'
import type { RunnerCalls } from './api.ts'
import {
  type Masker,
  type OutputBlock,
  outputStream,
  safeJson,
} from './step.ts'

export const readResult = Effect.fn('runner.readResult')(function* (
  sandbox: Sandbox,
  path: string,
  masker: Masker,
  ok: boolean,
) {
  const read = yield* Effect.result(
    sandbox.readFile(path, defaults.run.resultBytes),
  )
  if (Result.isFailure(read)) {
    if (read.failure.reason === 'ended') return yield* read.failure
    if (read.failure.reason === 'not_found') return {}
    if (read.failure.reason === 'not_a_file')
      return 'The result file is a link or not a regular file.'
    if (read.failure.reason === 'too_large')
      return `The result file exceeds ${defaults.run.resultBytes / 1024} KB.`
    return `Could not read result file: ${read.failure.message}`
  }
  const text = new TextDecoder().decode(read.success).trim()
  if (!text) return {}
  const parsed = Result.try((): unknown => JSON.parse(text))
  if (Result.isFailure(parsed)) return 'The result file is not JSON.'
  if (!ok && !Predicate.isObject(parsed.success)) return {}
  const file = safeJson(masker, parsed.success)
  if (Result.isFailure(file))
    return `Invalid result file: ${file.failure.message}`
  return { file: file.success }
})

export const runCommand = Effect.fn('runner.runCommand')(
  function* (
    sandbox: Sandbox,
    env: Readonly<Record<string, string>>,
    phase: 'setup' | 'start' | 'action',
    command: string,
    timeoutMs: number,
    stopping: Deferred.Deferred<void>,
    masker: Masker,
    enqueue: (
      events: ReadonlyArray<OutputBlock>,
    ) => Effect.Effect<void, Effect.Error<ReturnType<RunnerCalls['append']>>>,
  ) {
    const scope = yield* Scope.fork(yield* Effect.scope)
    const spawn = Scope.provide(scope)(
      sandbox.spawn(['/bin/sh', '-c', command], {
        env,
        cwd: sandbox.workspace,
      }),
    )
    const stop = Deferred.await(stopping)
    // The command can already be running before spawn replies. Both waits
    // share one deadline, measured from the runner's stop.
    const deadline =
      phase === 'action'
        ? Fiber.join(
            yield* Effect.forkScoped(
              Effect.andThen(stop, Effect.sleep(defaults.runner.actionStopMs)),
            ),
          )
        : stop
    if (Deferred.isDoneUnsafe(stopping)) return 'stopped' as const
    const process = yield* Effect.raceFirst(spawn, deadline)
    if (!process) return 'interrupted' as const
    let stopped = false
    const drain = Effect.fnUntraced(function* (stream: 'out' | 'error') {
      const output = outputStream(
        masker,
        phase === 'action' ? { command, stream } : { command, phase, stream },
      )
      yield* Stream.runForEach(
        stream === 'out' ? process.stdout : process.stderr,
        (bytes) => enqueue(output.read(bytes)),
      ).pipe(
        // A provider may signal a closed pipe instead of EOF after we stop it.
        Effect.catchTag('SandboxError', (error) =>
          stopped ? Effect.void : Effect.fail(error),
        ),
      )
      yield* enqueue(output.end())
    })
    // End the command on stop, but let both readers reach EOF and flush masked text.
    const end = Effect.timeoutOption(process.end, timeoutMs)
    const result = yield* Effect.all(
      {
        stdout: drain('out'),
        stderr: drain('error'),
        // A provider can close input before it reports that the command never started.
        stdin: Effect.result(Stream.run(Stream.empty, process.stdin)),
        end: Effect.ensuring(
          Effect.map(Effect.raceFirst(end, deadline), (result) => {
            stopped = result === undefined
            return result
          }),
          Scope.close(scope, Exit.void),
        ),
      },
      { concurrency: 'unbounded' },
    ).pipe(
      // Once spawned, 'ended' can mean just a closed command pipe.
      Effect.catchTag(['SandboxError', 'SandboxFileError'], () => Effect.void),
    )
    if (!result) return 'lost' as const
    if (!result.end) return 'interrupted' as const
    if (Option.isNone(result.end)) return 'timeout' as const
    if (
      Result.isFailure(result.stdin) &&
      result.end.value.kind !== 'not_started'
    )
      return 'lost' as const
    return result.end.value
  },
  Effect.scoped,
  Effect.catchTag(['SandboxError', 'SandboxFileError'], (error) =>
    error.reason === 'ended'
      ? Effect.fail(error)
      : Effect.succeed({ kind: 'not_started' as const, detail: error.message }),
  ),
)
