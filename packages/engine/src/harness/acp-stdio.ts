import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Queue,
  Scope,
  Stream,
} from 'effect'
import { defaults } from '../store/defaults.ts'
import { HarnessStartError, type SessionSpec } from './types.ts'

function notStarted(cause: unknown) {
  return new HarnessStartError({
    reason: 'not_started',
    message: 'The sandbox could not start the ACP wrapper.',
    cause,
  })
}

export const openAcpStdio = Effect.fnUntraced(function* (
  installation: {
    readonly command: readonly string[]
    readonly executable: string
  },
  { sandbox, env }: Pick<SessionSpec, 'sandbox' | 'env'>,
) {
  const processScope = yield* Scope.fork(yield* Effect.scope)
  const peer = yield* sandbox
    .spawn(installation.command, {
      cwd: sandbox.workspace,
      env: {
        ...env,
        CLAUDE_CONFIG_DIR: sandbox.config,
        CLAUDE_CODE_EXECUTABLE: installation.executable,
        CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ENABLE_TOOL_SEARCH: 'false',
      },
    })
    .pipe(Scope.provide(processScope), Effect.mapError(notStarted))
  // A descendant can hold stdout open after the wrapper exits. Stop waiting
  // for replies independently of draining the transcript.
  const lost = yield* Deferred.make<HarnessStartError>()
  const disconnect = (cause: unknown) =>
    Deferred.succeed(lost, notStarted(cause))
  const startup = yield* Effect.forkScoped(
    peer.end.pipe(
      Effect.mapError(notStarted),
      Effect.flatMap((end) =>
        end.kind === 'not_started'
          ? Effect.fail(notStarted(end))
          : Effect.andThen(disconnect(end), Effect.never),
      ),
    ),
    { startImmediately: true },
  )
  const failed = startup.pollUnsafe()
  if (failed) return yield* failed
  const output = new TransformStream<Uint8Array, Uint8Array>()
  yield* Effect.forkScoped(Stream.runDrain(peer.stderr))
  yield* Effect.forkScoped(
    Stream.run(
      Stream.fromReadableStream({
        evaluate: () => output.readable,
        onError: (cause) => cause,
      }),
      peer.stdin,
    ).pipe(Effect.catch(disconnect)),
  )

  // Why bytes: capture starts only after session creation, and one handshake
  // can arrive in many small reads. Keep the prefix ahead of the live queue.
  let prefix: Buffer | undefined = Buffer.alloc(defaults.harness.startupBytes)
  let used = 0
  const raw = yield* Queue.bounded<Uint8Array, Cause.Done>(1)
  const transcript = Stream.suspend(() => {
    const initial = prefix?.subarray(0, used)
    prefix = undefined
    const live = Stream.fromQueue(raw)
    return initial?.length ? Stream.concat(Stream.succeed(initial), live) : live
  })
  // A stalled protocol reader must not keep the transcript open at disposal.
  const frames = yield* Queue.bounded<
    Uint8Array,
    HarnessStartError | Cause.Done
  >(1)
  let received = false
  const pump = yield* Effect.forkScoped(
    Stream.runForEach(
      Stream.interruptWhen(
        Stream.mapError(peer.stdout, notStarted),
        Fiber.join(startup),
      ),
      (bytes) => {
        if (bytes.length === 0) return Effect.void
        received = true
        if (prefix) {
          // The runner cannot drain raw until negotiation returns.
          if (used + bytes.length > prefix.length) {
            return Effect.fail(
              new HarnessStartError({
                reason: 'protocol',
                message: `ACP startup output exceeded ${prefix.length} bytes.`,
                cause: undefined,
              }),
            )
          }
          prefix.set(bytes, used)
          used += bytes.length
          return Queue.offer(frames, bytes)
        }
        return Effect.andThen(
          Queue.offer(raw, bytes),
          Queue.offer(frames, bytes),
        )
      },
    ).pipe(
      // The guard can close stdout before reporting a launch failure. An
      // empty pipe already proves negotiation cannot receive a response.
      Effect.tap(() =>
        received ? Effect.void : Effect.fail(notStarted(undefined)),
      ),
      Effect.catch((error) => Queue.fail(frames, error)),
      Effect.ensuring(Effect.andThen(Queue.end(raw), Queue.end(frames))),
    ),
    { startImmediately: true },
  )
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Queue.end(frames)
      yield* Queue.shutdown(frames)
      yield* Scope.close(processScope, Exit.void)
      // Why a deadline: the runner may already have abandoned capture.
      yield* Effect.timeoutOption(
        Effect.interruptible(Fiber.await(pump)),
        defaults.harness.drainMs,
      )
    }),
  )
  const input = Stream.toReadableStream(Stream.fromQueue(frames))
  return {
    input,
    output: output.writable,
    raw: transcript,
    disconnected: Deferred.await(lost),
  }
})
