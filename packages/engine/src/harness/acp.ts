import {
  type AnyMessage,
  client,
  ndJsonStream,
  RequestError,
  SessionConfigOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Predicate,
  type Scope,
  Stream,
} from 'effect'
import { catalogue } from '../runner/catalogue.ts'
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

const requestedMode = 'default'

function selectOption(options: SessionConfigOption[], id: string) {
  const [option, duplicate] = options.filter((item) => item.configId === id)
  if (duplicate) return undefined
  return option && SessionConfigOption.isSelect(option) ? option : undefined
}

function selected(options: SessionConfigOption[], id: string) {
  return selectOption(options, id)?.currentValue
}

function serverRefused(update: SessionUpdate) {
  if (!SessionUpdate.isNotice(update)) return false
  return (
    (update.severity === 'warning' &&
      update.title === 'MCP server "nigel" failed to start' &&
      update.description?.startsWith(
        'Its tools are unavailable in this session. ',
      )) ||
    (update.severity === 'info' &&
      update.title === 'MCP server "nigel" needs authentication' &&
      update.description ===
        'Its tools are unavailable until the server is authenticated.')
  )
}

function refusedMode(options: SessionConfigOption[], cause?: unknown) {
  const foundMode = selected(options, 'mode')
  return new HarnessStartError({
    reason: 'mode_not_confirmed',
    requestedMode,
    ...(foundMode !== undefined && { foundMode }),
    message: 'Claude Code did not confirm the permission mode.',
    cause,
  })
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
  let pending: { method: string; id: number; setsMode: boolean } | undefined
  let modeAnswered = false
  const wire = ndJsonStream(
    new WritableStream({
      write(bytes) {
        const frame = JSON.parse(Buffer.from(bytes).toString())
        if (frame.id === null && frame.error)
          throw failure('protocol', 'Unreadable ACP handshake.')
        if (frame.method && frame.id !== undefined)
          pending = {
            method: frame.method,
            id: frame.id,
            setsMode:
              frame.method === 'session/set_config_option' &&
              frame.params.configId === 'mode',
          }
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
          // Why: a configuration update can follow the reply in the same
          // read, before the fiber awaiting the reply resumes.
          if (pending.setsMode && 'result' in frame) modeAnswered = true
          pending = undefined
        }
        controller.enqueue(frame)
      },
      flush(controller) {
        controller.error(gone)
      },
    }),
  )
  return { readable, writable: wire.writable, modeAnswered: () => modeAnswered }
}

export const startAcpSession = Effect.fnUntraced(function* (
  installation: ClaudeInstallation,
  spec: SessionSpec,
): Effect.fn.Return<Session, HarnessStartError, Scope.Scope> {
  const names = new Set(spec.tools.tools.map((tool) => tool.name))
  if (catalogue().some((tool) => !names.has(tool.name)))
    return yield* failure(
      'tool_server',
      'The engine tool catalogue is incomplete.',
    )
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
  const refused = new Set<string>()
  let root: string | undefined
  const wire = handshake(input, output, gone, version)
  let fault: HarnessStartError | undefined
  const echo = yield* Deferred.make<string>()
  let firstKey: string | undefined
  const connection = client()
    .onRequest('session/request_permission', () => ({
      outcome: { outcome: 'cancelled' },
    }))
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      if (root === undefined) {
        if (serverRefused(update)) refused.add(sessionId)
        return
      }
      if (sessionId !== root) return
      if (serverRefused(update))
        fault = failure('tool_server', 'Claude Code refused the nigel server.')
      if (wire.modeAnswered() && SessionUpdate.isConfigOptionUpdate(update)) {
        const mode = selected(update.configOptions, 'mode')
        const model = selected(update.configOptions, 'model')
        if (
          (mode !== undefined && mode !== requestedMode) ||
          (spec.model !== undefined &&
            model !== undefined &&
            model !== spec.model)
        )
          fault = failure(
            'protocol',
            'Claude Code changed the session configuration.',
          )
      }
      if (fault) connection.close(fault)
      if (
        firstKey !== undefined &&
        (SessionUpdate.isUserMessage(update) ||
          SessionUpdate.isUserMessageChunk(update))
      )
        Deferred.doneUnsafe(echo, Effect.succeed(update.messageId))
    })
    .connect(wire)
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
  const { sessionId, configOptions = [] } = yield* Effect.tryPromise({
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
  root = sessionId
  if (refused.has(sessionId))
    return yield* failure(
      'tool_server',
      'Claude Code refused the nigel server.',
    )
  let options = configOptions
  const set = (configId: string, value: string) =>
    Effect.tryPromise({
      try: () =>
        connection.agent.request('session/set_config_option', {
          sessionId,
          configId,
          type: 'id',
          value,
        }),
      catch: (cause) =>
        configId === 'mode' &&
        cause instanceof RequestError &&
        cause.code !== -32000
          ? refusedMode(options, cause)
          : rejected(cause),
    })
  const wrongModel = failure(
    'protocol',
    'Claude Code did not confirm the requested model.',
  )
  if (spec.model !== undefined) {
    // Why: Claude Code can probe an unlisted id with an inference request.
    const model = selectOption(options, 'model')
    if (
      !model?.options.some((entry) =>
        'options' in entry
          ? entry.options.some((choice) => choice.value === spec.model)
          : entry.value === spec.model,
      )
    )
      return yield* wrongModel
    options = (yield* set('model', spec.model)).configOptions
    if (selected(options, 'model') !== spec.model) return yield* wrongModel
  }
  if (selected(options, 'mode') === undefined)
    return yield* refusedMode(options)
  options = (yield* set('mode', requestedMode)).configOptions
  if (selected(options, 'mode') !== requestedMode)
    return yield* refusedMode(options)
  if (spec.model !== undefined && selected(options, 'model') !== spec.model)
    return yield* wrongModel
  const discovery = yield* Effect.forkScoped(spec.tools.connected, {
    startImmediately: true,
  })
  const closed = Effect.promise(() => connection.closed)
  const sessionError = (cause: unknown) =>
    new HarnessError({
      reason:
        fault || cause instanceof RequestError ? 'protocol' : 'harness_gone',
      message: fault?.message ?? 'The first ACP prompt could not be confirmed.',
      cause,
    })
  const prompt = yield* Deferred.make<{ message: string; key: string }>()
  let withdrawn = false
  // Why: a caller can stop waiting after the wrapper has taken the prompt.
  const receipt = yield* Effect.forkScoped(
    Effect.gen(function* () {
      const { message, key } = yield* Deferred.await(prompt)
      if (withdrawn) return 'not_delivered' as const
      if (fault) return yield* sessionError(fault)
      const reply = yield* Effect.tryPromise({
        try: () =>
          connection.agent.request('session/prompt', {
            sessionId,
            idempotencyKey: key,
            prompt: [{ type: 'text', text: message }],
          }),
        catch: sessionError,
      })
      const id = yield* Effect.raceFirst(
        Deferred.await(echo),
        Effect.flatMap(closed, (cause) => Effect.fail(sessionError(cause))),
      )
      if (id !== reply.messageId)
        return yield* new HarnessError({
          reason: 'protocol',
          message: 'The first prompt echo did not match the receipt.',
          cause: undefined,
        })
      return 'next_turn' as const
    }),
  )
  const send = Effect.fnUntraced(function* (message: string, key: string) {
    if (firstKey === key) return yield* Fiber.join(receipt)
    if (fault) return yield* sessionError(fault)
    const discovered = discovery.pollUnsafe()
    if (firstKey !== undefined || !discovered || !Exit.isSuccess(discovered))
      return 'not_delivered' as const
    firstKey = key
    Deferred.doneUnsafe(prompt, Effect.succeed({ message, key }))
    return yield* Effect.onInterrupt(Fiber.join(receipt), () =>
      Effect.sync(() => {
        withdrawn = true
      }),
    )
  })
  const unsupported = () =>
    Effect.fail(
      new HarnessError({
        reason: 'protocol',
        message: 'This ACP session does not support this operation.',
        cause: undefined,
      }),
    )
  return {
    raw,
    ready: Effect.gen(function* () {
      yield* Effect.raceFirst(
        Fiber.join(discovery),
        Effect.flatMap(closed, () => Effect.fail(fault ?? gone)),
      )
      if (fault) return yield* fault
    }),
    events: Stream.drain(
      Stream.fromEffect(
        Effect.flatMap(closed, () =>
          fault ? Effect.fail(sessionError(fault)) : Effect.void,
        ),
      ),
    ),
    send,
    interrupt: unsupported,
    decidePermission: unsupported,
  }
})
