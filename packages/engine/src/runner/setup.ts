import { Effect, Exit, Option, Scope, Stream } from 'effect'
import type { Sandbox } from '../sandbox/types.ts'
import { defaults } from '../store/defaults.ts'
import type { RunnerCalls } from './api.ts'
import { type Masker, outputStream, type SafeEvent } from './step.ts'

export const runCommand = Effect.fn('runner.runCommand')(
  function* (
    sandbox: Sandbox,
    env: Readonly<Record<string, string>>,
    phase: 'setup' | 'start',
    command: string,
    masker: Masker,
    enqueue: (
      events: ReadonlyArray<SafeEvent>,
    ) => Effect.Effect<void, Effect.Error<ReturnType<RunnerCalls['append']>>>,
  ) {
    const scope = yield* Scope.fork(yield* Effect.scope)
    const process = yield* Scope.provide(scope)(
      sandbox.spawn(['/bin/sh', '-c', command], {
        env,
        cwd: sandbox.workspace,
      }),
    )
    const drain = Effect.fnUntraced(function* (stream: 'out' | 'error') {
      const output = outputStream(masker, { command, phase, stream })
      yield* Stream.runForEach(
        stream === 'out' ? process.stdout : process.stderr,
        (bytes) => enqueue(output.read(bytes)),
      )
      yield* enqueue(output.end())
    })
    // Descendants can keep the pipes open. Stop them on exit, before waiting for EOF.
    const result = yield* Effect.all(
      {
        stdout: drain('out'),
        stderr: drain('error'),
        stdin: Stream.run(Stream.empty, process.stdin),
        end: Effect.ensuring(
          Effect.timeoutOption(process.end, defaults.runner.setupMs),
          Scope.close(scope, Exit.void),
        ),
      },
      { concurrency: 'unbounded' },
    ).pipe(
      // Once spawned, 'ended' can mean just a closed command pipe.
      Effect.catchTag(['SandboxError', 'SandboxFileError'], () => Effect.void),
    )
    if (!result) return 'setup_failed' as const
    const { end } = result
    if (Option.isNone(end)) return 'setup_timeout' as const
    if (end.value.kind !== 'exited' || end.value.code !== 0)
      return 'setup_failed' as const
  },
  Effect.scoped,
  Effect.catchTag(['SandboxError', 'SandboxFileError'], (error) =>
    error.reason === 'ended'
      ? Effect.fail(error)
      : Effect.succeed('setup_failed' as const),
  ),
)
