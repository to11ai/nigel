import { type Cause, Effect, Queue, Stream } from 'effect'
import type { SandboxError } from '../sandbox/types.ts'
import { HarnessStartError, type SessionSpec } from './types.ts'

export const openAcpStdio = Effect.fnUntraced(function* (
  installation: {
    readonly command: readonly string[]
    readonly executable: string
  },
  { sandbox, env }: Pick<SessionSpec, 'sandbox' | 'env'>,
) {
  const peer = yield* sandbox
    .spawn(installation.command, {
      cwd: sandbox.workspace,
      env: {
        ...env,
        CLAUDE_CONFIG_DIR: sandbox.config,
        CLAUDE_CODE_EXECUTABLE: installation.executable,
      },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new HarnessStartError({
            reason: 'not_started',
            message: 'The sandbox could not start the ACP wrapper.',
            cause,
          }),
      ),
    )
  const output = new TransformStream<Uint8Array, Uint8Array>()
  yield* Effect.forkScoped(Stream.runDrain(peer.stderr))
  yield* Effect.forkScoped(
    Stream.run(
      Stream.fromReadableStream({
        evaluate: () => output.readable,
        onError: (cause) => cause,
      }),
      peer.stdin,
    ),
  )

  const raw = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  // A stalled protocol reader must not keep the transcript open at disposal.
  const frames = yield* Queue.bounded<Uint8Array, SandboxError | Cause.Done>(1)
  yield* Effect.forkScoped(
    Stream.runForEach(peer.stdout, (bytes) =>
      Effect.andThen(Queue.offer(raw, bytes), Queue.offer(frames, bytes)),
    ).pipe(
      Effect.catch((error) => Queue.fail(frames, error)),
      Effect.ensuring(Effect.andThen(Queue.end(raw), Queue.end(frames))),
    ),
  )
  const input = Stream.toReadableStream(Stream.fromQueue(frames))
  return { input, output: output.writable, raw: Stream.fromQueue(raw) }
})
