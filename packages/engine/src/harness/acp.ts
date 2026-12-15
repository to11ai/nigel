import {
  type AnyMessage,
  client,
  ndJsonStream,
  RequestError,
  SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  type Cause,
  Effect,
  Predicate,
  Queue,
  type Scope,
  Stream,
} from 'effect'
import { acpPermissions } from './acp-permissions.ts'
import { openAcpStdio } from './acp-stdio.ts'
import type { ClaudeInstallation } from './claude-code.ts'
import {
  HarnessError,
  type HarnessEvent,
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
  const events = yield* Queue.unbounded<HarnessEvent, Cause.Done>()
  const permissions = acpPermissions(spec.tools.tools, (event) =>
    Queue.offerUnsafe(events, event),
  )
  let root: string | undefined
  const connection = client()
    .onRequest('session/request_permission', ({ params, signal }) =>
      root && params.sessionId === root
        ? permissions.request(params, signal)
        : { outcome: { outcome: 'cancelled' as const } },
    )
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      if (root && sessionId === root && SessionUpdate.isToolCallUpdate(update))
        permissions.update(update)
    })
    .connect(handshake(input, output, gone, version))
  void connection.closed.then(() => {
    root = undefined
    permissions.close()
    Queue.endUnsafe(events)
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => connection.close(gone)))
  yield* Effect.forkScoped(
    Effect.map(disconnected, (error) => connection.close(error)),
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
  yield* Effect.tryPromise({
    try: async () => {
      const session = await connection.agent.request('session/new', {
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
      })
      if (!connection.signal.aborted) root = session.sessionId
    },
    catch: rejected,
  })
  const unsupported = () =>
    Effect.fail(
      new HarnessError({
        reason: 'protocol',
        message: 'This ACP session does not support turns.',
        cause: undefined,
      }),
    )
  return {
    raw,
    events: Stream.fromQueue(events),
    send: () => Effect.succeed('not_delivered' as const),
    interrupt: unsupported,
    decidePermission: (id, decision) =>
      Effect.sync(() => permissions.decide(id, decision)),
  }
})
