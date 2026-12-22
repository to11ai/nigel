import {
  type AnyMessage,
  BackgroundWork,
  client,
  DEFAULT_MAX_MESSAGE_BYTES,
  ndJsonStream,
  RequestError,
  SessionConfigOption,
  SessionUpdate,
  type UpdateSessionNotification,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Predicate,
  Queue,
  Schema,
  type Scope,
  Stream,
} from 'effect'
import { catalogue } from '../runner/catalogue.ts'
import { defaults } from '../store/defaults.ts'
import { conversation } from './acp-conversation.ts'
import { acpPermissions } from './acp-permissions.ts'
import { acpPrompts } from './acp-prompts.ts'
import { openAcpStdio } from './acp-stdio.ts'
import type { ClaudeInstallation } from './claude-code.ts'
import { claudeSelection } from './claude-tools.ts'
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

const terminalError = Schema.is(
  Schema.Struct({
    code: Schema.Int.check(Schema.isInt32()),
    message: Schema.String,
  }),
)

// Why: the SDK drops unreadable notifications and treats malformed optional
// stop fields as absent. Neither is evidence of a provider failure.
function checkUpdate(params: unknown) {
  if (!Predicate.isObject(params) || typeof params.sessionId !== 'string')
    throw failure('protocol', 'Invalid ACP session update.')
  const update = params.update
  if (!Predicate.isObject(update) || typeof update.sessionUpdate !== 'string')
    throw failure('protocol', 'Invalid ACP update kind.')
  if (update.sessionUpdate !== 'state_update') return
  if (typeof update.state !== 'string')
    throw failure('protocol', 'Invalid ACP foreground state.')
  if (update.state !== 'idle') return
  const { stopReason, error, background } = update
  if (stopReason != null && typeof stopReason !== 'string')
    throw failure('protocol', 'Invalid ACP stop reason.')
  if (stopReason === 'error' && error != null && !terminalError(error))
    throw failure('protocol', 'Invalid ACP terminal error.')
  if (
    background != null &&
    (!Array.isArray(background) ||
      !background.every(
        (work) =>
          BackgroundWork.isTerminal(work) ||
          BackgroundWork.isToolCall(work) ||
          BackgroundWork.isSubagent(work) ||
          BackgroundWork.isCustom(work),
      ))
  )
    throw failure('protocol', 'Invalid ACP background work.')
}

function handshake(
  input: ReadableStream<Uint8Array>,
  output: WritableStream<Uint8Array>,
  gone: HarnessStartError,
  version: HarnessStartError,
) {
  const writer = output.getWriter()
  // Why: the SDK keeps waiting after malformed lines and unmatched replies.
  const requests = new Map<number, { method: string; setsMode: boolean }>()
  let modeAnswered = false
  let prompted = false
  const wire = ndJsonStream(
    new WritableStream({
      write(bytes) {
        const frame = JSON.parse(Buffer.from(bytes).toString())
        if (frame.id === null && frame.error)
          throw failure('protocol', 'Unreadable ACP frame.')
        if (frame.method === 'session/prompt') prompted = true
        if (frame.method && frame.id !== undefined)
          requests.set(frame.id, {
            method: frame.method,
            setsMode:
              frame.method === 'session/set_config_option' &&
              frame.params.configId === 'mode',
          })
        return writer.write(bytes)
      },
    }),
    input,
  )
  const readable = wire.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(frame, controller) {
        if (!('method' in frame)) {
          const { id } = frame
          const pending = typeof id === 'number' && requests.get(id)
          if (!pending) throw failure('protocol', 'Unexpected ACP response id.')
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
          requests.delete(id)
        } else if (frame.method === 'session/update') checkUpdate(frame.params)
        controller.enqueue(frame)
      },
      flush(controller) {
        controller.error(gone)
      },
    }),
  )
  return {
    readable,
    writable: wire.writable,
    modeAnswered: () => modeAnswered,
    prompted: () => prompted,
  }
}

export const startAcpSession = Effect.fnUntraced(function* (
  installation: ClaudeInstallation,
  spec: SessionSpec,
): Effect.fn.Return<Session, HarnessStartError, Scope.Scope> {
  const selection = claudeSelection(spec)
  if (!selection)
    return yield* failure('protocol', 'Unsupported Claude Code inventory.')
  const { builtins, inventory } = selection
  const names = new Set(spec.tools.tools.map((tool) => tool.name))
  const expected = catalogue()
  if (
    spec.tools.tools.length !== expected.length ||
    expected.some((tool) => !names.has(tool.name))
  )
    return yield* failure(
      'tool_server',
      'The engine tool catalogue does not match the root tools.',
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
  let exited = false
  let buffered = 0
  const source = (name: string) => {
    if (!name.trim()) return {}
    const index = builtins.indexOf(name)
    if (index >= 0) {
      const slot = inventory?.slots[index]
      return slot === undefined ? {} : { source: slot }
    }
    const tool = name.slice('mcp__nigel__'.length)
    if (name.startsWith('mcp__nigel__') && names.has(tool))
      return { source: { server: 'nigel', tool } }
    return { source: 'prohibited' as const }
  }
  const { collect, finish, retainedBytes } = conversation(source)
  type Item = UpdateSessionNotification | HarnessEvent
  const events = yield* Queue.unbounded<
    { item: Item; bytes: number; delivered: number },
    Cause.Done
  >()
  function reserve(bytes: number) {
    if (buffered + retainedBytes() + bytes > DEFAULT_MAX_MESSAGE_BYTES) {
      fault = failure(
        'protocol',
        `Buffered ACP conversation exceeded ${DEFAULT_MAX_MESSAGE_BYTES} bytes.`,
      )
      connection.close(fault)
      return false
    }
    buffered += bytes
    return true
  }
  function enqueue(item: Item) {
    if (fault) return
    // Why bytes: the SDK dispatches the next frame without awaiting this
    // handler. A pending offer per frame would still grow without bound.
    const bytes = Buffer.byteLength(JSON.stringify(item))
    // Why: a reader can reach an early idle after later prompts were echoed.
    const delivered = prompts.delivered()
    if (reserve(bytes)) Queue.offerUnsafe(events, { item, bytes, delivered })
  }
  const permissions = acpPermissions(source, enqueue)
  const sessionError = (cause: unknown) => {
    const lost =
      cause instanceof HarnessStartError && cause.reason === 'not_started'
    return new HarnessError({
      reason: lost ? 'harness_gone' : 'protocol',
      message: lost
        ? 'The ACP wrapper disconnected.'
        : (fault?.message ?? 'Invalid ACP stream or response.'),
      cause,
    })
  }
  const connection = client()
    .onRequest('session/request_permission', ({ params, signal }) =>
      wire.prompted() && root && params.sessionId === root && !fault && !exited
        ? permissions.request(params, signal)
        : { outcome: { outcome: 'cancelled' as const } },
    )
    .onNotification('session/update', ({ params }) => {
      const { sessionId, update } = params
      if (root === undefined) {
        if (serverRefused(update)) refused.add(sessionId)
        enqueue(params)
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
      if (fault) {
        connection.close(fault)
        return
      }
      enqueue(params)
      if (fault) return
      if (SessionUpdate.isToolCallUpdate(update)) permissions.update(update)
      prompts.update(update)
    })
    .connect(wire)
  const prompts = acpPrompts(
    (message, key) =>
      connection.agent.request('session/prompt', {
        sessionId,
        idempotencyKey: key,
        prompt: [{ type: 'text', text: message }],
      }),
    (cause) => {
      if (!connection.signal.aborted)
        connection.close(
          failure('protocol', 'Invalid ACP prompt response.', cause),
        )
    },
    reserve,
  )
  const disposed = failure('not_started', 'The ACP session was closed.')
  void connection.closed.then(() => {
    const cause = connection.signal.reason
    root = undefined
    permissions.close()
    if (cause !== disposed) fault ??= rejected(cause)
    prompts.close(fault && sessionError(fault))
    Queue.endUnsafe(events)
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => connection.close(disposed)),
  )
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const error = yield* disconnected
      exited = true
      permissions.close()
      // Why: exit can precede the final stdout reads. During negotiation
      // there is no session to drain and a descendant may hold the pipe.
      if (wire.modeAnswered())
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
  const append = hello.capabilities.session.systemPrompt
  const { sessionId, configOptions = [] } = yield* Effect.tryPromise({
    try: async () => {
      const session = await connection.agent.request('session/new', {
        cwd: spec.sandbox.workspace,
        _meta: {
          claudeCode: {
            options: {
              settingSources: [],
              strictMcpConfig: true,
              promptSuggestions: false,
              tools: builtins,
              settings: {
                autoMemoryEnabled: false,
                disableBundledSkills: true,
                disableSkillShellExecution: true,
              },
            },
          },
        },
        systemPrompt:
          append && spec.instructions
            ? {
                mode: 'append',
                content: [{ type: 'text', text: spec.instructions }],
              }
            : undefined,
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
      return session
    },
    catch: rejected,
  })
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
  const prefix = !append && spec.instructions ? `${spec.instructions}\n\n` : ''
  const send = Effect.fnUntraced(function* (message: string, key: string) {
    const saved = prompts.saved(key)
    if (saved) return yield* Deferred.await(saved)
    if (fault) return yield* sessionError(fault)
    if (connection.signal.reason === disposed) return 'not_delivered' as const
    if (exited) return yield* sessionError(gone)
    const discovered = discovery.pollUnsafe()
    if (!discovered || !Exit.isSuccess(discovered))
      return 'not_delivered' as const
    if (!reserve(64 + Buffer.byteLength(key))) return yield* sessionError(fault)
    const answer = prompts.begin(key)
    // Why: only one prompt can carry the fallback instructions. If it is
    // refused, the next prompt must carry them instead.
    while (prefix && !prompts.delivered()) {
      const first = prompts.firstPending()
      if (!first) break
      yield* Deferred.await(first).pipe(
        Effect.onInterrupt(() => Deferred.succeed(answer, 'not_delivered')),
      )
      if (Deferred.isDoneUnsafe(answer)) return yield* Deferred.await(answer)
    }
    const content = prompts.delivered() ? message : prefix + message
    // Why: disabling slash commands can swallow the prompt instead of forwarding it.
    const text = content.trimStart().startsWith('/')
      ? `Literal text follows:\n${content}`
      : content
    return yield* prompts.send(text, key, answer)
  })
  const scope = yield* Effect.scope
  const cancel = Effect.tryPromise({
    try: () => {
      const sent = connection.agent.notify('session/cancel', { sessionId })
      permissions.close()
      return sent
    },
    catch: (cause) =>
      new HarnessError({
        reason: 'harness_gone',
        message: 'Could not interrupt Claude Code.',
        cause,
      }),
  })
  const cancelTurn = Effect.fnUntraced(function* (turn: number) {
    yield* cancel
    yield* Effect.forkIn(
      Effect.gen(function* () {
        yield* Effect.sleep(defaults.harness.cancelWaitMs)
        if (
          exited ||
          connection.signal.aborted ||
          prompts.currentTurn() !== turn
        )
          return
        yield* Effect.catch(cancel, (error) =>
          Effect.sync(() =>
            connection.close(failure('not_started', error.message, error)),
          ),
        )
      }),
      scope,
      { startImmediately: true },
    )
  })
  let interrupted:
    | { turn: number; sent: Fiber.Fiber<void, HarnessError> }
    | undefined
  const interrupt = Effect.fnUntraced(function* () {
    const turn = prompts.currentTurn()
    if (turn === undefined) return yield* cancel
    if (interrupted?.turn === turn) {
      const result = interrupted.sent.pollUnsafe()
      if (!result || Exit.isSuccess(result)) {
        permissions.close()
        return yield* Fiber.join(interrupted.sent)
      }
    }
    // Why: the runner can stop waiting while the first write is still in flight.
    const sent = yield* Effect.forkIn(cancelTurn(turn), scope, {
      startImmediately: true,
    })
    interrupted = { turn, sent }
    yield* Fiber.join(sent)
  })
  // Why no inventory: the pinned wrapper never reports the accepted tools
  // before a prompt. The runner refuses an unconfirmed selection.
  return {
    raw,
    ready: Effect.gen(function* () {
      yield* Effect.raceFirst(
        Fiber.join(discovery),
        Effect.flatMap(closed, () => Effect.fail(fault ?? gone)),
      )
      if (fault) return yield* fault
      if (exited) return yield* gone
    }),
    events: Stream.fromQueue(events).pipe(
      Stream.map(({ item, bytes, delivered }) => {
        buffered -= bytes
        if ('update' in item)
          return item.sessionId === sessionId
            ? collect(item.update, delivered)
            : []
        return [...collect(undefined), item]
      }),
      Stream.flattenIterable,
      Stream.concat(Stream.suspend(() => Stream.fromIterable(finish()))),
      Stream.concat(
        Stream.suspend(() =>
          fault ? Stream.fail(sessionError(fault)) : Stream.empty,
        ),
      ),
    ),
    send,
    interrupt,
    decidePermission: (id, decision) =>
      Effect.sync(() => permissions.decide(id, decision)),
  }
})
