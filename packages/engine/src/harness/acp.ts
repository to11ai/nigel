import {
  type AnyMessage,
  client,
  DEFAULT_MAX_MESSAGE_BYTES,
  ndJsonStream,
  RequestError,
  type UpdateSessionNotification,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  type Cause,
  Effect,
  Predicate,
  Queue,
  type Scope,
  Stream,
} from 'effect'
import { defaults } from '../store/defaults.ts'
import { conversation } from './acp-conversation.ts'
import { openAcpStdio } from './acp-stdio.ts'
import type { ClaudeInstallation } from './claude-code.ts'
import {
  HarnessError,
  HarnessStartError,
  type Session,
  type SessionSpec,
} from './types.ts'

function failure(
  reason: HarnessStartError['reason'],
  message: string,
  cause?: unknown,
) {
  return new HarnessStartError({ reason, message, cause })
}

function rejected(cause: unknown) {
  if (cause instanceof HarnessStartError) return cause
  if (cause instanceof RequestError && cause.code === -32000)
    return failure('login', 'The ACP wrapper requires authentication.', cause)
  return failure(
    'protocol',
    'The ACP wrapper rejected negotiation or sent an invalid response.',
    cause,
  )
}

function handshake(
  input: ReadableStream<Uint8Array>,
  output: WritableStream<Uint8Array>,
  gone: HarnessStartError,
  version: HarnessStartError,
) {
  const writer = output.getWriter()
  // Why: the SDK keeps waiting after malformed lines and unmatched replies.
  // During negotiation there is only one outstanding client request.
  let pending: { method: string; id: number } | undefined
  const wire = ndJsonStream(
    new WritableStream({
      write(bytes) {
        const frame = JSON.parse(Buffer.from(bytes).toString())
        if (frame.id === null && frame.error)
          throw failure('protocol', 'Unreadable ACP handshake.')
        if (frame.method && frame.id !== undefined)
          pending = { method: frame.method, id: frame.id }
        return writer.write(bytes)
      },
    }),
    input,
  )
  const readable = wire.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(frame, controller) {
        if (!('method' in frame)) {
          if (!pending || frame.id !== pending.id)
            throw failure('protocol', 'Unexpected ACP response id.')
          const result = 'result' in frame ? frame.result : undefined
          if (
            pending.method === 'initialize' &&
            Predicate.isObject(result) &&
            result.protocolVersion === 2 &&
            Predicate.isObject(result.info) &&
            !('version' in result.info)
          )
            throw version
          pending = undefined
        }
        controller.enqueue(frame)
      },
      flush(controller) {
        controller.error(gone)
      },
    }),
  )
  return { readable, writable: wire.writable }
}

export const startAcpSession = Effect.fnUntraced(function* (
  installation: ClaudeInstallation,
  spec: SessionSpec,
): Effect.fn.Return<Session, HarnessStartError, Scope.Scope> {
  const { input, output, raw, disconnected } = yield* openAcpStdio(
    installation,
    spec,
  )
  const gone = failure(
    'not_started',
    'The ACP wrapper closed during negotiation.',
  )
  const version = failure(
    'harness_version',
    `The wrapper did not report the installed version. Reinstall @agentclientprotocol/claude-agent-acp@${installation.wrapperVersion} and restart the runner.`,
  )
  let rootId: string | undefined
  let unread = 0
  let overflow: HarnessError | undefined
  const updates = yield* Queue.unbounded<
    { frame: UpdateSessionNotification; bytes: number },
    Cause.Done
  >()
  const connection = client()
    .onRequest('session/request_permission', () => ({
      outcome: { outcome: 'cancelled' },
    }))
    .onNotification('session/update', ({ params }) => {
      if (overflow || (rootId !== undefined && params.sessionId !== rootId))
        return
      // Why bytes: the SDK dispatches the next frame without awaiting this
      // handler. A pending offer per frame would still grow without bound.
      const bytes = Buffer.byteLength(JSON.stringify(params))
      if (unread + bytes > DEFAULT_MAX_MESSAGE_BYTES) {
        overflow = new HarnessError({
          reason: 'protocol',
          message: `Unread ACP updates exceeded ${DEFAULT_MAX_MESSAGE_BYTES} bytes.`,
          cause: undefined,
        })
        Queue.endUnsafe(updates)
      } else if (Queue.offerUnsafe(updates, { frame: params, bytes }))
        unread += bytes
    })
    .connect(handshake(input, output, gone, version))
  void connection.closed.then(() => Queue.endUnsafe(updates))
  yield* Effect.addFinalizer(() => Effect.sync(() => connection.close(gone)))
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const error = yield* disconnected
      // Why: exit can precede the final stdout reads. During negotiation
      // there is no session to drain and a descendant may hold the pipe.
      if (rootId !== undefined)
        yield* Effect.timeoutOption(
          Effect.promise(() => connection.closed),
          defaults.harness.drainMs,
        )
      connection.close(error)
    }),
    { startImmediately: true },
  )
  const hello = yield* Effect.tryPromise({
    try: () =>
      connection.agent.request('initialize', {
        protocolVersion: 2,
        info: { name: 'nigel', version: '0.1' },
      }),
    catch: rejected,
  })
  if (hello.info.version !== installation.wrapperVersion) return yield* version
  if (!hello.capabilities?.session?.mcp?.http)
    return yield* failure(
      'protocol',
      'The ACP wrapper does not support HTTP MCP.',
    )
  const { sessionId } = yield* Effect.tryPromise({
    try: () =>
      connection.agent.request('session/new', {
        cwd: spec.sandbox.workspace,
        mcpServers: [
          {
            type: 'http',
            name: 'nigel',
            url: spec.tools.address,
            headers: [
              { name: 'Authorization', value: `Bearer ${spec.tools.token}` },
            ],
          },
        ],
      }),
    catch: rejected,
  })
  rootId = sessionId
  const unsupported = () =>
    Effect.fail(
      new HarnessError({
        reason: 'protocol',
        message: 'This ACP session does not support turns.',
        cause: undefined,
      }),
    )
  const root = Stream.fromQueue(updates).pipe(
    Stream.map(({ frame, bytes }) => {
      unread -= bytes
      return frame
    }),
    Stream.filter((frame) => frame.sessionId === sessionId),
    Stream.map((frame) => frame.update),
  )
  return {
    raw,
    events: root.pipe(
      Stream.concat(Stream.succeed(undefined)),
      Stream.map(conversation()),
      Stream.flattenIterable,
      Stream.concat(
        Stream.suspend(() => (overflow ? Stream.fail(overflow) : Stream.empty)),
      ),
    ),
    send: () => Effect.succeed('not_delivered' as const),
    interrupt: unsupported,
    decidePermission: unsupported,
  }
})
