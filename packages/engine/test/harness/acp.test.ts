import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { assert, it } from '@effect/vitest'
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Queue,
  Schedule,
  Scheduler,
  Scope,
  Sink,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'
import { policyFor } from '../../src/definition/working-tools.ts'
import { startAcpSession } from '../../src/harness/acp.ts'
import { openAcpStdio } from '../../src/harness/acp-stdio.ts'
import { claudeWorkingTools } from '../../src/harness/claude-tools.ts'
import type {
  EngineTools,
  HarnessEvent,
  Session,
  StopReason,
} from '../../src/harness/types.ts'
import { captureTranscript } from '../../src/runner/capture.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import { maskerOf } from '../../src/runner/step.ts'
import { memoryTranscripts } from '../../src/runner/transcripts.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import {
  type ProcessEnd,
  type Sandbox,
  SandboxError,
} from '../../src/sandbox/types.ts'
import { connect } from '../helpers/mcp.ts'
import { steeringContract } from './steering.ts'

const localSandbox = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  )
  const provider = yield* localSandboxProvider({ root })
  return yield* provider.create({ id: 'acp' })
})

const installation = {
  command: [process.execPath, join(import.meta.dirname, 'acp-peer.mjs')],
  executable: '/checked/claude',
  wrapperVersion: '0.117.1',
}

const tools: EngineTools = {
  address: 'http://localhost/mcp',
  token: 'test',
  tools: catalogue(),
  connected: Effect.never,
  call: () => Effect.die('unexpected call'),
}

const start = (box: Sandbox, engine = tools, model?: string, empty = false) =>
  startAcpSession(installation, {
    sandbox: box,
    ...(model === 'sonnet' &&
      policyFor(
        { capabilities: { files: 'read' } },
        claudeWorkingTools('desk'),
      )),
    ...(empty && { inventory: { qualification: null, slots: [] } as const }),
    env: { ATTEMPT: 'acp' },
    delegation: false,
    instructions: 'Check',
    tools: engine,
    ...(model && { model }),
  })

function options(mode: string, model = 'small') {
  return (
    [
      ['mode', mode, ['auto', 'default']],
      ['model', model, ['small', 'large', 'sonnet']],
    ] as const
  ).map(([configId, currentValue, values]) => ({
    type: 'select',
    configId,
    name: configId,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  }))
}

const scriptedSession = Effect.fnUntraced(function* (
  scenario: string,
  engine = tools,
  prompts: string[] = [],
  beforeReply: Effect.Effect<void> = Effect.void,
  empty = false,
) {
  const model =
    scenario === 'minimal'
      ? undefined
      : scenario === 'reader'
        ? 'sonnet'
        : 'large'
  let current = 'small'
  const provider = yield* fakeSandboxProvider({ name: 'peer' })
  const box = yield* provider.create({ id: 'acp' })
  const stdout = yield* Queue.unbounded<Uint8Array, SandboxError | Cause.Done>()
  const end = yield* Deferred.make<ProcessEnd>()
  const replies = yield* Queue.unbounded<{ id: string; result: unknown }>()
  const submissions = yield* Queue.unbounded<{
    id: number
    key: string
    message: string
  }>()
  const send = (...frames: object[]) =>
    Queue.offer(
      stdout,
      Buffer.from(
        frames
          .map((frame) => `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
          .join(''),
      ),
    )
  const refusal = send({
    method: 'session/update',
    params: {
      sessionId: 'root',
      update: {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: 'MCP server "nigel" failed to start',
        description:
          'Its tools are unavailable in this session. Run /mcp for the error.',
      },
    },
  })
  let pending: number | undefined
  let cancels = 0
  const stdin = Sink.forEach(
    Effect.fnUntraced(function* (bytes: Uint8Array) {
      const { method, id, params, result } = JSON.parse(
        Buffer.from(bytes).toString(),
      )
      if (method === 'initialize') {
        assert.strictEqual(params.protocolVersion, 2)
        if (scenario === 'stdin')
          return yield* new SandboxError({
            reason: 'ended',
            message: 'broken input',
            cause: undefined,
          })
        if (scenario === 'broken') {
          yield* Queue.offer(stdout, Buffer.from('not JSON\n'))
          return
        }
        const version = scenario === 'wrong-version' ? '1.0.0' : '0.117.1'
        const http = scenario === 'bad-http' ? true : {}
        yield* send({
          id: scenario === 'unmatched' ? 'other' : id,
          result: {
            protocolVersion: scenario === 'v1' ? 1 : 2,
            info: {
              name: 'peer',
              version: scenario === 'missing-version' ? undefined : version,
            },
            capabilities:
              scenario === 'no-http'
                ? {}
                : {
                    session: {
                      mcp: { http },
                      systemPrompt:
                        scenario === 'minimal' || scenario === 'fallback'
                          ? undefined
                          : {},
                    },
                  },
          },
        })
      } else if (id === 'permission') {
        assert.deepStrictEqual(result, { outcome: { outcome: 'cancelled' } })
        if (scenario === 'server') yield* refusal
        const configOptions = options('auto').map((option) => {
          if (option.configId !== 'model') return option
          const choices = scenario.endsWith('unlisted')
            ? option.options.filter((entry) => entry.value !== 'large')
            : option.options
          return {
            ...option,
            options: scenario.startsWith('grouped')
              ? choices.map((choice) => ({
                  groupId: `group-${choice.value}`,
                  name: choice.name,
                  options: [choice],
                }))
              : choices,
          }
        })
        const created = {
          id: pending,
          result: { sessionId: 'root', configOptions },
        }
        if (scenario.startsWith('early-'))
          yield* send({
            method: 'session/update',
            params: {
              sessionId: scenario === 'early-child' ? 'child' : 'root',
              update:
                scenario === 'early-action'
                  ? { ...idle, state: 'requires_action' }
                  : running,
            },
          })
        if (scenario === 'immediate')
          yield* send(created, update(bash), request('early', bash))
        else yield* send(created)
      } else if (!method) {
        yield* Queue.offer(replies, { id, result })
        if (id === 'next' && scenario === 'immediate')
          yield* send({ id: pending, result: { messageId: 'one' } })
      } else if (method === 'session/set_config_option') {
        assert.isFalse(scenario.endsWith('unlisted'))
        if (params.configId === 'model') {
          assert.deepStrictEqual(params, {
            sessionId: 'root',
            configId: 'model',
            type: 'id',
            value: model,
          })
          if (scenario !== 'wrong-model') current = params.value
          yield* send({
            id,
            result: { configOptions: options('auto', current) },
          })
        } else {
          assert.deepStrictEqual(params, {
            sessionId: 'root',
            configId: 'mode',
            type: 'id',
            value: 'default',
          })
          const reply = {
            id,
            result: {
              configOptions: options(
                scenario === 'refused' ? 'auto' : 'default',
                current,
              ),
            },
          }
          if (
            scenario === 'drift' ||
            scenario === 'model-drift' ||
            scenario === 'before-mode'
          ) {
            const snapshot = {
              method: 'session/update',
              params: {
                sessionId: 'root',
                update: {
                  sessionUpdate: 'config_option_update',
                  configOptions:
                    scenario === 'model-drift'
                      ? options('default', 'small')
                      : options('auto', current),
                },
              },
            }
            if (scenario === 'before-mode') yield* send(snapshot, reply)
            else yield* send(reply, snapshot)
          } else if (scenario === 'denied')
            yield* send({ id, error: { code: -32602, message: 'refused' } })
          else yield* send(reply)
          if (scenario === 'late-server') yield* refusal
        }
      } else if (method === 'session/cancel') {
        assert.deepStrictEqual(params, { sessionId: 'root' })
        cancels++
      } else if (method === 'session/prompt') {
        prompts.push(params.prompt[0].text)
        if (scenario === 'steering' || scenario === 'fallback') {
          assert.strictEqual(params.prompt.length, 1)
          assert.strictEqual(params.prompt[0].type, 'text')
          yield* Queue.offer(submissions, {
            id,
            key: params.idempotencyKey,
            message: params.prompt[0].text,
          })
          return
        }
        assert.deepStrictEqual(params, {
          sessionId: 'root',
          idempotencyKey: 'first',
          prompt: [
            {
              type: 'text',
              text: scenario === 'minimal' ? 'Check\n\nStart' : 'Start',
            },
          ],
        })
        yield* send({
          method: 'session/update',
          params: {
            sessionId: 'root',
            update: {
              sessionUpdate: 'user_message',
              messageId: 'one',
              content: params.prompt,
            },
          },
        })
        if (scenario === 'immediate') {
          pending = id
          return yield* Effect.asVoid(
            send(request('next', { toolCallId: 'call' })),
          )
        }
        yield* beforeReply
        yield* send({
          id,
          result: { messageId: scenario === 'mismatch' ? 'two' : 'one' },
        })
      } else {
        assert.strictEqual(method, 'session/new')
        assert.strictEqual(params.cwd, box.workspace)
        const options = params._meta.claudeCode.options
        assert.deepStrictEqual(options.settingSources, [])
        assert.strictEqual(options.strictMcpConfig, true)
        assert.strictEqual(options.promptSuggestions, false)
        assert.isUndefined(options.allowedTools)
        assert.sameMembers(
          options.tools,
          empty
            ? []
            : scenario === 'reader'
              ? ['Read', 'Glob', 'Grep']
              : ['Read', 'Write', 'Edit', 'Bash'],
        )
        assert.strictEqual(options.settings.autoMemoryEnabled, false)
        assert.strictEqual(options.settings.disableSkillShellExecution, true)
        assert.strictEqual(options.settings.disableBundledSkills, true)
        assert.deepStrictEqual(
          params.systemPrompt,
          scenario === 'minimal' || scenario === 'fallback'
            ? undefined
            : {
                mode: 'append',
                content: [{ type: 'text', text: 'Check' }],
              },
        )
        assert.deepStrictEqual(params.mcpServers, [
          {
            type: 'http',
            name: 'nigel',
            url: engine.address,
            headers: [
              { name: 'Authorization', value: `Bearer ${engine.token}` },
            ],
          },
        ])
        if (scenario === 'gone') {
          // A descendant still holds stdout after the wrapper exits.
          yield* Deferred.succeed(end, { kind: 'exited', code: 1 })
        } else if (scenario === 'eof') {
          yield* Queue.end(stdout)
        } else if (scenario === 'stdout') {
          yield* Queue.fail(
            stdout,
            new SandboxError({
              reason: 'ended',
              message: 'broken output',
              cause: undefined,
            }),
          )
        } else if (scenario === 'login') {
          yield* send({ id, error: { code: -32000, message: 'refused' } })
        } else if (scenario === 'bad-session') {
          yield* send({ id, result: {} })
        } else {
          pending = id
          yield* send({
            method: 'session/update',
            params: {
              sessionId: 'root',
              update: { sessionUpdate: 'state_update', state: 'idle' },
            },
          })
          yield* send({
            id: 'permission',
            method: 'session/request_permission',
            params: {
              sessionId: 'root',
              title: 'Check',
              options: [
                { optionId: 'once', name: 'Allow', kind: 'allow_once' },
              ],
            },
          })
        }
      }
    }),
  )
  const session = yield* start(
    {
      ...box,
      spawn: Effect.fnUntraced(function* (
        ...args: Parameters<Sandbox['spawn']>
      ) {
        const peer = yield* box.spawn(...args)
        yield* Effect.addFinalizer(() => Queue.end(stdout))
        return {
          ...peer,
          stdin,
          stdout: Stream.fromQueue(stdout),
          end: Deferred.await(end),
        }
      }),
    },
    engine,
    model,
    empty,
  )
  return {
    ...session,
    submissions,
    cancels: () => cancels,
    sendFrame: send,
    update: (update: object, sessionId = 'root') =>
      send({ method: 'session/update', params: { sessionId, update } }),
    exit: Deferred.succeed(end, { kind: 'exited', code: 0 }),
    reply: Queue.take(replies),
    malformed: Queue.offer(stdout, Buffer.from('not JSON\n')),
    finish: Queue.end(stdout),
    pollReply: Queue.poll(replies),
  }
})

const choices = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_always' },
  { optionId: 'a', name: 'Allow', kind: 'reject_once' },
  { optionId: 'z', name: 'Reject', kind: 'allow_once' },
]

const bash = {
  toolCallId: 'call',
  name: 'Bash',
  kind: 'execute',
  rawInput: { command: '  echo "a b"\npwd  ' },
}

function request(id: string, toolCall: object, overrides = {}) {
  return {
    id,
    method: 'session/request_permission',
    params: {
      sessionId: 'root',
      title: 'Read README',
      options: choices,
      subject: { type: 'tool_call', toolCall },
      ...overrides,
    },
  }
}

const permissionPeer = Effect.gen(function* () {
  const session = yield* scriptedSession('minimal', {
    ...tools,
    connected: Effect.void,
  })
  assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
  const events = yield* Queue.unbounded<HarnessEvent>()
  yield* Effect.forkScoped(
    Stream.runForEach(session.events, (event) => Queue.offer(events, event)),
  )
  const permission = Effect.gen(function* () {
    const event = yield* Queue.take(events)
    if (event.type !== 'permission')
      return assert.fail(`Unexpected ${event.type}`)
    return event
  })
  return { ...session, permission, event: Queue.take(events) }
})

const text = (text: string) => ({ type: 'text', text })
const chunk = (messageId: string, value: string) => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: text(value),
})
const idle = { sessionUpdate: 'state_update', state: 'idle' }
const running = { ...idle, state: 'running' }

const steeringPeer = Effect.gen(function* () {
  const session = yield* scriptedSession('steering', {
    ...tools,
    connected: Effect.void,
  })
  assert.isDefined(session.ready)
  yield* session.ready
  return session
})

it.effect('repeats an ignored cancel once while insertion is pending', () =>
  Effect.gen(function* () {
    const session = yield* steeringPeer
    const pending = yield* Effect.forkScoped(session.send('Start', 'first'))
    const { id } = yield* Queue.take(session.submissions)
    yield* session.update(running)
    const sync = Effect.gen(function* () {
      yield* session.sendFrame(request('sync', {}))
      assert.strictEqual((yield* session.reply).id, 'sync')
    })
    yield* sync
    const waiter = yield* Effect.forkScoped(session.interrupt(), {
      startImmediately: true,
    })
    yield* Fiber.interrupt(waiter)
    yield* session.interrupt()
    yield* session.update(idle, 'child')
    yield* session.update({ ...idle, state: 'requires_action' })
    yield* TestClock.adjust(1999)
    yield* sync
    assert.strictEqual(session.cancels(), 1)
    yield* TestClock.adjust(1)
    yield* sync
    assert.strictEqual(session.cancels(), 2)
    yield* TestClock.adjust(4000)
    yield* sync
    assert.strictEqual(session.cancels(), 2)
    yield* session.sendFrame({
      id,
      error: { code: -32800, message: 'cancelled' },
    })
    assert.strictEqual(yield* Fiber.join(pending), 'not_delivered')
  }),
)

it.effect.each(['idle', 'restart', 'close'])(
  'disarms a pending cancel on %s without waiting for delivery',
  (boundary) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(steeringPeer)
      const pending = yield* Effect.forkScoped(session.send('Start', 'first'))
      yield* Queue.take(session.submissions)
      yield* session.update(running)
      const events = yield* Queue.unbounded<HarnessEvent>()
      yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) =>
          Queue.offer(events, event),
        ),
      )
      for (const id of ['write', 'again']) {
        yield* session.sendFrame(request(id, bash))
        const event = yield* Queue.take(events)
        if (event.type !== 'permission')
          return assert.fail(`Unexpected ${event.type}`)
        yield* session.interrupt()
        yield* session.decidePermission(event.id, 'allow')
        assert.deepStrictEqual(yield* session.reply, { id, result: cancelled })
      }
      assert.isUndefined(pending.pollUnsafe())
      if (boundary !== 'close') {
        yield* session.update({
          ...idle,
          stopReason: 'cancelled',
          background: [{ type: 'tool_call', toolCallId: 'job' }],
        })
        if (boundary === 'restart') yield* session.update(running)
        yield* session.sendFrame(request('sync', {}))
        yield* session.reply
        assert.deepStrictEqual(yield* Queue.take(events), gap)
        assert.deepStrictEqual(yield* Queue.take(events), {
          type: 'turn_end',
          reason: 'cancelled',
          delivered: 0,
          unprompted: true,
          background: ['job'],
        })
      } else yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust(3000)
      if (boundary !== 'close') {
        yield* session.sendFrame(request('sync', {}))
        yield* session.reply
        yield* Scope.close(scope, Exit.void)
      }
      assert.strictEqual(session.cancels(), 1)
      assert.strictEqual(yield* Fiber.join(pending), 'not_delivered')
    }),
)

it.effect(
  'interrupting a held fallback send retires its key before dispatch',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('fallback', {
        ...tools,
        connected: Effect.void,
      })
      assert.isDefined(session.ready)
      yield* session.ready
      const first = yield* Effect.forkScoped(session.send('Start', 'first'))
      const { id } = yield* Queue.take(session.submissions)
      const held = session.send('Discard', 'held')
      const owner = yield* Effect.forkScoped(held, { startImmediately: true })
      const repeat = yield* Effect.forkScoped(held, { startImmediately: true })
      yield* Fiber.interrupt(owner)
      yield* session.update({ sessionUpdate: 'user_message', messageId: 'one' })
      yield* session.sendFrame({ id, result: { messageId: 'one' } })
      assert.strictEqual(yield* Fiber.join(first), 'next_turn')
      assert.strictEqual(yield* Fiber.join(repeat), 'not_delivered')
      assert.strictEqual(yield* held, 'not_delivered')
      assert.strictEqual(yield* Queue.size(session.submissions), 0)
    }),
)

it.effect.each(['steering', 'fallback'])(
  'keeps later sends literal without repeating standing instructions (%s)',
  (scenario) =>
    Effect.gen(function* () {
      const session = yield* scriptedSession(scenario, {
        ...tools,
        connected: Effect.void,
      })
      assert.isDefined(session.ready)
      yield* session.ready
      const command = ' \t/init @note\n  λ'
      const refused = yield* Effect.forkScoped(
        session.send('Discard', 'discard'),
      )
      const attempt = yield* Queue.take(session.submissions)
      assert.strictEqual(
        attempt.message,
        scenario === 'fallback' ? 'Check\n\nDiscard' : 'Discard',
      )
      const start = yield* Effect.forkScoped(session.send('Start', 'first'), {
        startImmediately: true,
      })
      yield* session.sendFrame({
        id: attempt.id,
        error: { code: -32800, message: 'cancelled' },
      })
      assert.strictEqual(yield* Fiber.join(refused), 'not_delivered')
      for (const [key, message, expected, way] of [
        [
          'first',
          'Start',
          scenario === 'fallback' ? 'Check\n\nStart' : 'Start',
          'next_turn',
        ],
        ['note', command, `Literal text follows:\n${command}`, 'during_turn'],
        ['later', command, `Literal text follows:\n${command}`, 'next_turn'],
      ] as const) {
        const pending =
          key === 'first'
            ? start
            : yield* Effect.forkScoped(session.send(message, key))
        const sent = yield* Queue.take(session.submissions)
        assert.strictEqual(sent.key, key)
        assert.strictEqual(sent.message, expected)
        if (key === 'first')
          assert.strictEqual(
            yield* session.send('Discard', 'discard'),
            'not_delivered',
          )
        yield* session.update({
          sessionUpdate: 'user_message',
          messageId: key,
          content: [text(sent.message)],
        })
        if (key === 'first') yield* session.update(running)
        if (key === 'note')
          yield* session.update({ ...idle, stopReason: 'end_turn' })
        yield* session.sendFrame({ id: sent.id, result: { messageId: key } })
        assert.strictEqual(yield* Fiber.join(pending), way)
      }
      yield* session.finish
      assert.deepStrictEqual(yield* beforeLoss(session), [
        { type: 'usage', partial: true },
        { type: 'turn_end', reason: 'end', delivered: 2, background: [] },
      ])
    }),
)

it.effect.each(['close', 'disconnect'])(
  'a saved answer survives %s without admitting new keys',
  (end) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(steeringPeer)
      const send = session.send('one', 'a')
      const pending = yield* Effect.forkScoped(send)
      const { id } = yield* Queue.take(session.submissions)
      yield* session.update({ sessionUpdate: 'user_message', messageId: 'one' })
      yield* session.sendFrame({ id, result: { messageId: 'one' } })
      assert.strictEqual(yield* Fiber.join(pending), 'next_turn')
      const other = session.send('two', 'b')
      if (end === 'close') {
        yield* Scope.close(scope, Exit.void)
        assert.strictEqual(yield* other, 'not_delivered')
      } else {
        yield* session.finish
        yield* beforeLoss(session)
        assert.strictEqual((yield* Effect.flip(other)).reason, 'harness_gone')
      }
      assert.strictEqual(yield* send, 'next_turn')
      assert.strictEqual(yield* Queue.size(session.submissions), 0)
    }),
)

it.effect.each([-32800, -32603])(
  'a rejection (%i) cannot retract the only root insertion',
  (code) =>
    Effect.gen(function* () {
      const session = yield* steeringPeer
      const first = yield* Effect.forkScoped(session.send('one', 'a'))
      const { id } = yield* Queue.take(session.submissions)
      yield* session.update({ sessionUpdate: 'user_message', messageId: 'one' })
      yield* session.sendFrame({
        id,
        error: { code, message: 'no', data: { lifecycle: 'refused' } },
      })
      assert.strictEqual(
        (yield* Effect.flip(Fiber.join(first))).reason,
        'protocol',
      )
      yield* beforeLoss(session, 'protocol')
    }),
)

it.effect(
  'rejecting a concurrent send preserves an earlier echo for its own receipt',
  () =>
    Effect.gen(function* () {
      const session = yield* steeringPeer
      const first = yield* Effect.forkScoped(session.send('one', 'a'))
      const a = yield* Queue.take(session.submissions)
      const second = yield* Effect.forkScoped(session.send('two', 'b'))
      const b = yield* Queue.take(session.submissions)
      yield* session.update({ sessionUpdate: 'user_message', messageId: 'one' })
      yield* session.sendFrame({
        id: b.id,
        error: { code: -32800, message: 'cancelled' },
      })
      assert.strictEqual(yield* Fiber.join(second), 'not_delivered')
      yield* session.sendFrame({ id: a.id, result: { messageId: 'one' } })
      assert.strictEqual(yield* Fiber.join(first), 'next_turn')
    }),
)

it.live('saved refusals count against the ACP conversation limit', () =>
  Effect.gen(function* () {
    const session = yield* steeringPeer
    yield* Effect.forkScoped(Stream.runDrain(session.raw))
    for (let i = 0; i < 64; i++) {
      const key = String(i).padStart(255, 'x')
      const pending = yield* Effect.forkScoped(session.send('one', key))
      const { id } = yield* Queue.take(session.submissions)
      yield* session.sendFrame({
        id,
        error: { code: -32800, message: 'cancelled' },
      })
      assert.strictEqual(yield* Fiber.join(pending), 'not_delivered')
    }
    // The retained summary leaves 16 KiB. The keys alone use 16,320 bytes.
    const part = 'x'.repeat(1024 * 1024)
    const block = {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'summary',
    }
    for (let i = 0; i < 31; i++)
      yield* session.update({ ...block, content: text(part) })
    yield* session.update({ ...block, content: text(part.slice(16384)) })
    yield* session.finish
    assert.isEmpty(yield* beforeLoss(session, 'protocol'))
  }),
)

it.effect('a single insertion cannot confirm two outstanding keys', () =>
  Effect.gen(function* () {
    const session = yield* steeringPeer
    const first = yield* Effect.forkScoped(session.send('one', 'a'))
    const a = yield* Queue.take(session.submissions)
    const second = yield* Effect.forkScoped(session.send('two', 'b'))
    const b = yield* Queue.take(session.submissions)
    const messageId = 'same'
    yield* session.update({
      sessionUpdate: 'user_message',
      messageId,
      content: [text('one')],
    })
    yield* session.sendFrame({ id: a.id, result: { messageId } })
    assert.strictEqual(yield* Fiber.join(first), 'next_turn')
    yield* session.sendFrame({ id: b.id, result: { messageId } })
    assert.strictEqual(
      (yield* Effect.flip(Fiber.join(second))).reason,
      'protocol',
    )
  }),
)

it.effect.each([-32800, -32602])(
  'a rejected prompt (%i) consumes no insertion and never replays',
  (code) =>
    Effect.gen(function* () {
      const session = yield* steeringPeer
      const pending = yield* Effect.forkScoped(session.send('one', 'a'))
      const { id } = yield* Queue.take(session.submissions)
      yield* session.sendFrame({ id, error: { code, message: 'no' } })
      assert.strictEqual(yield* Fiber.join(pending), 'not_delivered')
      assert.strictEqual(yield* session.send('one', 'a'), 'not_delivered')
      const next = yield* Effect.forkScoped(session.send('two', 'b'))
      const b = yield* Queue.take(session.submissions)
      assert.strictEqual(b.key, 'b')
      yield* session.update({ sessionUpdate: 'user_message', messageId: 'two' })
      yield* session.sendFrame({ id: b.id, result: { messageId: 'two' } })
      assert.strictEqual(yield* Fiber.join(next), 'next_turn')
    }),
)

it.effect.each(['receipt', 'echo'])(
  'close releases duplicate waiters with only the %s and never replays the key',
  (evidence) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(steeringPeer)
      const note = session.send('one', 'a')
      const first = yield* Effect.forkScoped(note)
      const { id } = yield* Queue.take(session.submissions)
      const repeat = yield* Effect.forkScoped(note)
      if (evidence === 'receipt')
        yield* session.sendFrame({ id, result: { messageId: 'one' } })
      yield* session.update(
        { sessionUpdate: 'user_message', messageId: 'one' },
        evidence === 'receipt' ? 'child' : 'root',
      )
      yield* session.sendFrame(request('sync', {}))
      yield* session.reply
      assert.isUndefined(first.pollUnsafe())
      assert.isUndefined(repeat.pollUnsafe())
      yield* Scope.close(scope, Exit.void)
      for (const wait of [Fiber.join(first), Fiber.join(repeat), note])
        assert.strictEqual(yield* wait, 'not_delivered')
      assert.strictEqual(yield* Queue.size(session.submissions), 0)
    }),
)

steeringContract(
  Effect.fnUntraced(function* (scenario) {
    const session = yield* steeringPeer
    const requests: string[][] = []
    const history: string[] = []
    const infer = () => requests.push([...history])
    const keys: string[] = []
    const drained = yield* Queue.unbounded<void>()
    let ended = false
    let snapshots = 0
    const stop = Effect.gen(function* () {
      snapshots++
      yield* session.update({ ...idle, stopReason: 'end_turn' })
    })
    let acknowledge: Effect.Effect<void> = Effect.void
    let insert: Effect.Effect<void> = Effect.void
    yield* Effect.forkScoped(
      Stream.runForEach(
        Stream.fromQueue(session.submissions),
        ({ id, key, message }) =>
          Effect.gen(function* () {
            keys.push(key)
            if (key === 'rejected') {
              yield* session.sendFrame({
                id,
                error: {
                  code: -32603,
                  data: { lifecycle: 'refused' },
                  message: 'refused',
                },
              })
              return
            }
            const messageId = `user-${id}`
            const echo = Effect.gen(function* () {
              history.push(message)
              yield* session.update({
                sessionUpdate: 'user_message',
                messageId,
                content: [text(message)],
              })
            })
            const reply = Effect.asVoid(
              session.sendFrame({ id, result: { messageId } }),
            )
            if (key === 'boundary' || (scenario === 'tool' && key === 'note')) {
              yield* reply
              insert = echo
              return
            }
            yield* echo
            if (key === 'note') {
              acknowledge = reply
              return
            }
            yield* reply
            if (key !== 'prompt' && key !== 'redirect') return
            yield* session.update(running)
            infer()
            if (key === 'redirect') return
            if (
              scenario === 'tool' ||
              scenario === 'duplicate idle' ||
              scenario === 'late reply' ||
              scenario === 'ignored interrupt'
            )
              yield* session.sendFrame(
                update({ ...bash, status: 'in_progress' }),
              )
            if (scenario === 'generation') {
              yield* session.update(chunk('agent', 'Checking'))
            }
            if (scenario === 'permission') {
              yield* session.sendFrame(request('decision', bash))
            }
          }),
      ),
    )
    return {
      session: {
        ...session,
        events: Stream.tap(session.events, (event) =>
          event.type === 'notice' && event.text === 'drained'
            ? Queue.offer(drained, undefined)
            : Effect.void,
        ),
      },
      requests,
      settle: Effect.gen(function* () {
        if (ended) return
        // Round-trip an unidentified request behind pending sends, then
        // wait for the event reader to pass the peer's last update.
        yield* Effect.yieldNow
        yield* session.sendFrame(request('sync', {}))
        const reply = yield* session.reply
        if (scenario === 'late reply' && session.cancels() && !snapshots) {
          snapshots++
          yield* session.update({ ...idle, stopReason: 'cancelled' })
        }
        if (reply.id === 'decision') {
          assert.deepStrictEqual(reply.result, {
            outcome: { outcome: 'selected', optionId: 'a' },
          })
          yield* stop
          yield* session.reply
        }
        yield* session.update({
          sessionUpdate: 'notice',
          severity: 'info',
          title: 'drained',
        })
        yield* Queue.take(drained)
      }),
      idleSnapshots: Effect.sync(() => snapshots),
      acknowledge: Effect.suspend(() => acknowledge),
      insert: Effect.gen(function* () {
        yield* insert
        yield* session.update(running)
        infer()
      }),
      release: Effect.gen(function* () {
        if (scenario === 'exit') {
          ended = true
          yield* session.finish
          return
        }
        if (
          scenario === 'tool' ||
          (scenario === 'duplicate idle' && !snapshots)
        )
          yield* session.sendFrame(update({ status: 'completed' }))
        if (scenario === 'tool') {
          assert.deepStrictEqual(keys, ['prompt', 'note'])
          yield* insert
          infer()
          infer()
          return
        }
        if (scenario === 'duplicate idle' && !snapshots)
          assert.deepStrictEqual(keys, ['prompt', 'boundary'])
        infer()
        yield* stop
        if (scenario === 'duplicate idle' && snapshots === 1) yield* stop
      }),
      finish: stop,
    }
  }),
)

const beforeLoss = Effect.fnUntraced(function* (
  session: Session,
  reason = 'harness_gone',
) {
  const seen: HarnessEvent[] = []
  const error = yield* Effect.flip(
    Stream.runForEach(session.events, (event) =>
      Effect.sync(() => seen.push(event)),
    ),
  )
  assert.strictEqual(error.reason, reason)
  return seen
})

it.live.each([
  'exit',
  'malformed',
  'invalid state',
  'invalid error',
  'large code',
  'invalid background',
])(
  '%s during a turn fails the stream after flushing without inventing an end',
  (scenario) =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('minimal')
      yield* session.update(running)
      yield* session.update(chunk('a', 'partial'))
      if (scenario === 'exit') yield* session.exit
      else if (scenario === 'malformed') yield* session.malformed
      else if (scenario === 'invalid background')
        yield* session.update({ ...idle, background: [{ type: 'terminal' }] })
      else if (scenario === 'invalid error' || scenario === 'large code')
        yield* session.update({
          ...idle,
          stopReason: 'error',
          error: {
            code: scenario === 'large code' ? 2147483648 : 'bad',
            message: 'quota',
          },
        })
      else yield* session.update({ ...idle, state: 42 })
      yield* session.finish
      assert.deepStrictEqual(
        yield* beforeLoss(
          session,
          scenario === 'exit' ? 'harness_gone' : 'protocol',
        ),
        [{ type: 'message', text: 'partial' }, gap],
      )
    }),
)

it.live.each(['early-running', 'early-action', 'early-child'])(
  'matches %s before session creation to the right idle, even with a late reader',
  (scenario) =>
    Effect.gen(function* () {
      const session = yield* scriptedSession(scenario, {
        ...tools,
        connected: Effect.void,
      })
      const ended = { ...idle, stopReason: 'end_turn' }
      yield* session.update({ ...idle, stopReason: 'cancelled' }, 'child')
      yield* session.update(ended)
      yield* session.update(ended)
      assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
      yield* session.update(running)
      yield* session.update(ended)
      yield* session.finish
      const first: HarnessEvent = {
        type: 'turn_end',
        reason: 'end',
        delivered: 0,
        unprompted: true,
        background: [],
      }
      assert.deepStrictEqual(yield* beforeLoss(session), [
        ...(scenario === 'early-child' ? [] : [gap, first]),
        gap,
        { type: 'turn_end', reason: 'end', delivered: 1, background: [] },
      ])
    }),
)

it.live('only a root transition to idle ends work, even across a retry', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('minimal', {
      ...tools,
      connected: Effect.void,
    })
    const ended = { ...idle, stopReason: 'end_turn' }
    yield* session.update(ended)
    assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
    yield* session.update(running)
    yield* session.update({ ...idle, state: 'requires_action' })
    yield* session.update(ended, 'child')
    yield* session.update({
      sessionUpdate: 'notice',
      severity: 'error',
      title: 'Retrying after max_tokens',
    })
    yield* session.update({ ...running, stopReason: 'max_tokens' })
    yield* session.update(chunk('a', 'done'))
    yield* session.update({
      ...ended,
      background: [{ type: 'tool_call', toolCallId: 'job' }],
    })
    yield* session.update(ended)
    yield* session.update(running, 'child')
    yield* session.update(ended)
    yield* session.update({ ...idle, state: 'requires_action' })
    yield* session.update({ ...idle, stopReason: 'cancelled' })
    yield* session.finish
    assert.deepStrictEqual(yield* beforeLoss(session), [
      { type: 'notice', text: 'Retrying after max_tokens' },
      { type: 'message', text: 'done' },
      gap,
      { type: 'turn_end', reason: 'end', delivered: 1, background: ['job'] },
      gap,
      {
        type: 'turn_end',
        reason: 'cancelled',
        delivered: 1,
        unprompted: true,
        background: [],
      },
    ])
  }),
)

const gap = { type: 'usage', partial: true } as const

const conversation = Effect.fnUntraced(function* (updates: object[]) {
  const session = yield* scriptedSession('minimal')
  for (const update of updates) yield* session.update(update)
  yield* session.finish
  return yield* beforeLoss(session)
})

it.live(
  'counts only root model deltas once and keeps incomplete readings',
  () =>
    Effect.gen(function* () {
      const token_count = {
        inputTokens: 7,
        outputTokens: 0,
        cachedInputTokens: 13,
        cachedWriteTokens: 2,
        totalTokens: 22,
      }
      const end = {
        ...idle,
        stopReason: 'end_turn',
        usage: token_count,
        _meta: {
          quota: {
            token_count,
            model_usage: [
              { model: 'small', token_count },
              {
                model: 'large',
                token_count: { inputTokens: 3, outputTokens: -1 },
              },
            ],
          },
        },
      }
      const session = yield* scriptedSession('minimal')
      yield* session.update(running)
      yield* session.update(end, 'child')
      yield* session.update({
        sessionUpdate: 'usage_update',
        used: 301,
        size: 500,
      })
      yield* session.update({
        sessionUpdate: 'usage_update',
        cost: { amount: 0.5, currency: 'USD' },
      })
      yield* session.update(end)
      yield* session.update(end)
      yield* session.finish
      assert.deepStrictEqual(yield* beforeLoss(session), [
        { type: 'usage', context: { used: 301, size: 500 } },
        { type: 'usage', cost: { usd: 0.5, source: 'harness' } },
        {
          type: 'usage',
          partial: true,
          tokens: [
            { model: 'small', kind: 'input', count: 7 },
            { model: 'small', kind: 'output', count: 0 },
            { model: 'small', kind: 'cache_read', count: 13 },
            { model: 'small', kind: 'cache_write', count: 2 },
            { model: 'large', kind: 'input', count: 3 },
          ],
        },
        {
          type: 'turn_end',
          reason: 'end',
          delivered: 0,
          unprompted: true,
          background: [],
        },
      ])
    }),
)

it.live('patches occupancy independently of cumulative USD readings', () =>
  Effect.gen(function* () {
    const update = { sessionUpdate: 'usage_update' }
    const cost = { currency: 'USD', amount: 0.25 }
    assert.deepStrictEqual(
      yield* conversation([
        { ...update, size: 500 },
        { ...update, used: 0, cost: { ...cost, amount: 0 } },
        { ...update, used: 37, cost },
        { ...update, used: null, cost },
        { ...update, size: 800 },
        { ...update, cost: { currency: 'EUR', amount: 5 } },
      ]),
      [
        {
          type: 'usage',
          context: { used: 0, size: 500 },
          cost: { usd: 0, source: 'harness' },
        },
        {
          type: 'usage',
          context: { used: 37, size: 500 },
          cost: { usd: 0.25, source: 'harness' },
        },
        { type: 'usage', cost: { usd: 0.25, source: 'harness' } },
        gap,
      ],
    )
  }),
)

it.live('classifies only terminal codes and Claude fields, never prose', () =>
  Effect.gen(function* () {
    const failure = (code: number, data?: object) => ({
      stopReason: 'error',
      error: { code, message: 'Quota exceeded. Run /login. Cancelled.', data },
    })
    const provider = (errorKind: string, rateLimit?: object) =>
      failure(-32603, { errorKind, rateLimit })
    const rejected = { status: 'rejected', resetsAt: 1800000000 }
    const resetsAt = '2027-01-16T12:00:00.000Z'
    const cases: [object, StopReason, string?][] = [
      [{ stopReason: 'refusal' }, 'refused'],
      [{ stopReason: 'max_tokens' }, 'limit'],
      [{ stopReason: 'max_turn_requests' }, 'limit'],
      [{ stopReason: 'future' }, 'error'],
      [{}, 'error'],
      [failure(-32000), 'login'],
      [failure(-32800), 'cancelled'],
      [failure(-32003, { resetsAt, rateLimit: rejected }), 'quota', resetsAt],
      [failure(-32003, { resetsAt: '2027-02-30T12:00:00Z' }), 'quota'],
      [provider('rate_limit', rejected), 'quota', '2027-01-15T08:00:00.000Z'],
      [provider('rate_limit', { status: 'rejected', resetsAt: 1e30 }), 'quota'],
      [
        provider('rate_limit', { ...rejected, status: 'allowed_warning' }),
        'rate_limit',
      ],
      [provider('rate_limit'), 'rate_limit'],
      [provider('account_on_hold'), 'owner_limit'],
      [provider('billing_error'), 'owner_limit'],
      [provider('verification_required'), 'owner_limit'],
      [provider('authentication_failed'), 'login'],
      [provider('oauth_org_not_allowed'), 'login'],
      [provider('cloud_credential_error'), 'login'],
      [provider('max_output_tokens'), 'limit'],
      [provider('overloaded'), 'overloaded'],
      [provider('server_error'), 'unreachable'],
      [provider('model_not_found'), 'unsupported'],
      [provider('invalid_request'), 'error'],
      [provider('future', rejected), 'error'],
      [failure(-32123, { errorKind: 'billing_error' }), 'error'],
    ]
    assert.deepStrictEqual(
      yield* conversation(
        cases.flatMap(([stop]) => [running, { ...idle, ...stop }]),
      ),
      cases.flatMap(([, reason, resetAt]) => [
        gap,
        {
          type: 'turn_end',
          reason,
          ...(resetAt && { resetAt }),
          delivered: 0,
          unprompted: true,
          background: [],
        },
      ]),
    )
  }),
)

it.live(
  'orders text and a one-shot decision around the first gated prompt',
  () =>
    Effect.gen(function* () {
      const discovery = yield* Deferred.make<void>()
      const prompts: string[] = []
      const session = yield* scriptedSession(
        'minimal',
        { ...tools, connected: Deferred.await(discovery) },
        prompts,
      )
      assert.strictEqual(yield* session.send('Early', 'early'), 'not_delivered')
      yield* Deferred.succeed(discovery, undefined)
      assert.isDefined(session.ready)
      yield* session.ready
      assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
      const events = yield* Queue.unbounded<HarnessEvent>()
      yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) =>
          Queue.offer(events, event),
        ),
      )
      yield* session.update(chunk('a', 'before'))
      yield* session.sendFrame(
        update(bash),
        request('decision', { toolCallId: 'call' }),
      )
      assert.deepStrictEqual(yield* Queue.take(events), {
        type: 'message',
        text: 'before',
      })
      const permission = yield* Queue.take(events)
      if (permission.type !== 'permission')
        return assert.fail('Missing permission')
      yield* session.decidePermission(permission.id, 'allow')
      yield* session.decidePermission(permission.id, 'deny')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'decision',
        result: { outcome: { outcome: 'selected', optionId: 'z' } },
      })
      yield* session.sendFrame(
        update({ status: 'in_progress' }),
        update({ status: 'completed' }),
      )
      yield* session.update({
        sessionUpdate: 'compaction_update',
        compactionId: 'c',
        status: 'completed',
      })
      const call = {
        type: 'tool_call',
        id: 'call',
        title: 'Bash',
        kind: 'execute',
      } as const
      assert.deepStrictEqual(yield* Queue.take(events), {
        ...call,
        status: 'started',
      })
      assert.deepStrictEqual(yield* Queue.take(events), {
        ...call,
        status: 'completed',
      })
      assert.deepStrictEqual(yield* Queue.take(events), { type: 'compaction' })
      assert.deepStrictEqual(prompts, ['Check\n\nStart'])
      assert.strictEqual((yield* session.pollReply)._tag, 'None')
    }),
)

it.live('the exit drain cannot admit a first prompt after late discovery', () =>
  Effect.gen(function* () {
    const discovery = yield* Deferred.make<void>()
    const prompts: string[] = []
    const session = yield* scriptedSession(
      'minimal',
      { ...tools, connected: Deferred.await(discovery) },
      prompts,
    )
    yield* session.exit
    yield* session.sendFrame(request('early', bash))
    assert.deepStrictEqual(yield* session.reply, {
      id: 'early',
      result: cancelled,
    })
    yield* Deferred.succeed(discovery, undefined)
    assert.isDefined(session.ready)
    assert.strictEqual(
      (yield* Effect.flip(session.ready)).reason,
      'not_started',
    )
    assert.strictEqual(
      (yield* Effect.flip(session.send('Start', 'first'))).reason,
      'harness_gone',
    )
    assert.isEmpty(prompts)
    yield* session.finish
  }),
)

it.live(
  'drains final updates in order when the wrapper exits ahead of the reader',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('minimal')
      const raw = yield* Effect.forkScoped(Stream.runDrain(session.raw), {
        startImmediately: true,
      })
      const notice = { sessionUpdate: 'notice', severity: 'info' }
      for (let i = 0; i < 100; i++)
        yield* session.update({ ...notice, title: String(i) })
      yield* session.update(chunk('a', 'last'))
      yield* session.update({
        sessionUpdate: 'compaction_update',
        compactionId: '1',
        status: 'completed',
      })
      yield* session.exit
      yield* session.finish
      yield* Fiber.join(raw)
      assert.deepStrictEqual(yield* beforeLoss(session), [
        ...Array.from({ length: 100 }, (_, i) => ({
          type: 'notice' as const,
          text: String(i),
        })),
        { type: 'message', text: 'last' },
        { type: 'compaction' },
      ])
    }),
)

it.live(
  'fails explicitly when unread root updates exceed the ACP byte budget',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('minimal')
      yield* Effect.forkScoped(Stream.runDrain(session.raw), {
        startImmediately: true,
      })
      const large = {
        sessionUpdate: 'user_message_chunk',
        messageId: 'echo',
        content: text('x'.repeat(1024 * 1024)),
      }
      for (let i = 0; i < 31; i++) yield* session.update(large)
      yield* session.update(chunk('a', 'last accepted'))
      yield* session.update(large)
      assert.isDefined(session.ready)
      assert.strictEqual((yield* Effect.flip(session.ready)).reason, 'protocol')
      const seen: unknown[] = []
      const failure = yield* Effect.flip(
        Stream.runForEach(session.events, (event) =>
          Effect.sync(() => {
            seen.push(event)
          }),
        ),
      )
      assert.strictEqual(failure.reason, 'protocol')
      assert.deepStrictEqual(seen, [{ type: 'message', text: 'last accepted' }])
    }),
)

it.live('draining updates does not free retained conversation data', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('minimal')
    yield* Effect.forkScoped(Stream.runDrain(session.raw), {
      startImmediately: true,
    })
    const lengths: number[] = []
    const reading = yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) =>
        Effect.sync(() => {
          if (event.type === 'message') lengths.push(event.text.length)
        }),
      ),
      { startImmediately: true },
    )
    const part = 'x'.repeat(1024 * 1024)
    yield* session.update(chunk('old', part))
    yield* session.update(chunk('old', part))
    yield* session.update(idle)
    yield* session.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: part,
      status: 'completed',
    })
    yield* session.update({
      sessionUpdate: 'compaction_update',
      compactionId: part,
      status: 'completed',
    })
    yield* session.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'open',
      title: part,
    })
    for (let i = 0; i < 14; i++) {
      yield* session.update(chunk(i % 2 ? 'a' : 'c', part))
      yield* session.update({
        sessionUpdate: 'compaction_summary_chunk',
        compactionId: i % 2 ? 'b' : 'd',
        content: text(part),
      })
    }
    // The flushed 2 MiB must leave room for the next 31 MiB.
    yield* session.sendFrame(request('barrier', bash))
    assert.deepStrictEqual(yield* session.reply, {
      id: 'barrier',
      result: cancelled,
    })
    yield* session.update(chunk('a', part))
    yield* session.finish
    assert.strictEqual(
      (yield* Effect.flip(Fiber.join(reading))).reason,
      'protocol',
    )
    assert.deepStrictEqual(
      lengths,
      [2, 7, 7].map((n) => n * part.length),
    )
  }),
)

it.live('reconciles interleaved messages before a notice, idle and close', () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* conversation([
        chunk('a', 'draft'),
        chunk('b', 'two'),
        chunk('c', 'removed'),
        {
          sessionUpdate: 'agent_message',
          messageId: 'a',
          content: [text('o'), text('ne')],
        },
        { sessionUpdate: 'agent_message', messageId: 'c', content: null },
        chunk('a', '!'),
        { sessionUpdate: 'agent_message', messageId: 'b' },
        {
          sessionUpdate: 'notice',
          severity: 'warning',
          title: 'Wait',
          description: 'Retrying',
        },
        chunk('d', 'three'),
        idle,
        idle,
        chunk('e', 'four'),
      ]),
      [
        { type: 'message', text: 'one!' },
        { type: 'message', text: 'two' },
        { type: 'notice', text: 'Wait\nRetrying' },
        { type: 'message', text: 'three' },
        { type: 'message', text: 'four' },
      ],
    )
  }),
)

it.live('reports each call once at start and once at its patched end', () =>
  Effect.gen(function* () {
    const first = { sessionUpdate: 'tool_call_update', toolCallId: '1' }
    const second = { ...first, toolCallId: '2' }
    const read = {
      type: 'tool_call',
      id: '1',
      kind: 'read',
      title: 'Inspect',
    } as const
    const other = {
      type: 'tool_call',
      id: '2',
      kind: 'other',
      title: 'Check',
    } as const
    assert.deepStrictEqual(
      yield* conversation([
        chunk('a', 'before'),
        { ...first, status: 'pending', title: 'Inspect', kind: 'read' },
        { ...first, status: 'in_progress' },
        { ...second, status: 'in_progress', kind: 'future', title: 'Check' },
        { ...first, status: 'in_progress', title: 'Inspect file' },
        { ...second, status: 'cancelled' },
        { ...first, status: 'completed' },
        { ...first, status: 'completed' },
      ]),
      [
        { type: 'message', text: 'before' },
        { ...read, status: 'started' },
        { ...other, status: 'started' },
        { ...other, status: 'failed' },
        { ...read, status: 'completed', title: 'Inspect file' },
      ],
    )
  }),
)

it.live(
  'keeps the final summary or its absence once per successful compaction',
  () =>
    Effect.gen(function* () {
      const done = { sessionUpdate: 'compaction_update', status: 'completed' }
      const part = { sessionUpdate: 'compaction_summary_chunk' }
      assert.deepStrictEqual(
        yield* conversation([
          chunk('a', 'before'),
          { ...part, compactionId: 'a', content: text('draft') },
          { ...part, compactionId: 'b', content: text('keep') },
          { ...done, compactionId: 'a', summary: [text('final')] },
          { ...done, compactionId: 'a' },
          { ...part, compactionId: 'b', content: text(' both') },
          { ...done, compactionId: 'b' },
          { ...done, compactionId: 'c' },
          { ...done, compactionId: 'c' },
          { ...done, compactionId: 'd', status: 'failed' },
          chunk('b', 'after'),
          idle,
        ]),
        [
          { type: 'message', text: 'before' },
          { type: 'compaction', summary: 'final' },
          { type: 'compaction', summary: 'keep both' },
          { type: 'compaction' },
          { type: 'message', text: 'after' },
        ],
      )
    }),
)

it.live(
  'retains masked inbound frames in wire order even when the conversation replaces them',
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(scriptedSession('minimal'))
      yield* session.update(chunk('a', 'child only'), 'child')
      for (const update of [
        chunk('a', 'private-value'),
        chunk('b', 'second'),
        {
          sessionUpdate: 'agent_message',
          messageId: 'a',
          content: [text('first')],
        },
        idle,
        {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u',
          content: text(Array.from({ length: 5000 }, (_, i) => i).join(',')),
        },
        { sessionUpdate: 'notice', title: 'done', severity: 'info' },
      ])
        yield* session.update(update)
      const capture = yield* Effect.forkScoped(
        captureTranscript(session.raw, maskerOf(['private-value']), 1024),
      )
      assert.deepStrictEqual(
        yield* Stream.runCollect(Stream.take(session.events, 3)),
        [
          { type: 'message', text: 'first' },
          { type: 'message', text: 'second' },
          { type: 'notice', text: 'done' },
        ],
      )
      yield* Scope.close(scope, Exit.void)
      const store = memoryTranscripts()
      const attempt = { run: 'run_01m904g9m0fparxt416r4hcvva', attempt: 2 }
      yield* store.put(attempt, yield* Fiber.join(capture))
      const bytes = store.read(attempt)
      assert.isDefined(bytes)
      assert.isAtMost(bytes.length, 1024)
      const raw = gunzipSync(bytes).toString()
      assert.notInclude(raw, 'private-value')
      assert.deepStrictEqual(
        Array.from(raw.matchAll(/"text":"([^"]+)"/gu), (match) => match[1]),
        ['child only', '***', 'second', 'first'],
      )
      assert.isTrue(raw.endsWith('\n[Remaining transcript left out]\n'))
      yield* store.delete(attempt)
      assert.isUndefined(store.read(attempt))
    }),
)

it.live(
  'a request before any update asks about the full command without reporting execution',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      yield* session.sendFrame(request('first', bash))
      const event = yield* session.permission
      assert.deepStrictEqual(event, {
        type: 'permission',
        id: event.id,
        kind: 'execute',
        subject: '  echo "a b"\npwd  ',
        title: 'Read README',
      })
      yield* session.decidePermission(event.id, 'allow')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'first',
        result: { outcome: { outcome: 'selected', optionId: 'z' } },
      })
    }),
)

it.live('interrupt withdraws a pending write before a late allowance', () =>
  Effect.gen(function* () {
    const session = yield* permissionPeer
    yield* session.sendFrame(request('first', bash))
    const event = yield* session.permission
    yield* session.interrupt()
    yield* session.decidePermission(event.id, 'allow')
    assert.deepStrictEqual(yield* session.reply, {
      id: 'first',
      result: { outcome: { outcome: 'cancelled' } },
    })
  }),
)

it.live(
  'discovery permissions bind one search path and a one-shot choice',
  () =>
    Effect.gen(function* () {
      const peer = yield* scriptedSession('reader', {
        ...tools,
        connected: Effect.void,
      })
      assert.strictEqual(yield* peer.send('Start', 'first'), 'next_turn')
      const events = yield* Queue.unbounded<HarnessEvent>()
      yield* Effect.forkScoped(
        Stream.runForEach(peer.events, (event) => Queue.offer(events, event)),
      )
      for (const [name, source, decision, optionId] of [
        ['Glob', 1, 'deny', 'a'],
        ['Grep', 2, 'allow', 'z'],
      ] as const) {
        const call = { toolCallId: name, name, kind: 'search' }
        for (const rawInput of [
          { pattern: '*' },
          { path: 'src', command: 'pwd' },
          { path: 'src', file_path: 'other' },
        ]) {
          yield* peer.sendFrame(request(name, { ...call, rawInput }))
          assert.strictEqual((yield* Queue.take(events)).type, 'notice')
          assert.deepStrictEqual(yield* peer.reply, {
            id: name,
            result: cancelled,
          })
        }
        yield* peer.sendFrame(
          request(name, {
            ...call,
            rawInput: { path: 'src', pattern: 'tree' },
          }),
        )
        const event = yield* Queue.take(events)
        if (event.type !== 'permission')
          return assert.fail('Missing permission')
        assert.deepStrictEqual(
          [event.source, event.kind, event.subject],
          [source, 'search', 'src'],
        )
        yield* peer.decidePermission(event.id, decision)
        assert.deepStrictEqual(yield* peer.reply, {
          id: name,
          result: { outcome: { outcome: 'selected', optionId } },
        })
      }
    }),
)

it.live.each(['mcp__ambient__read', 'mcp__nigel__unknown', 'ExitPlanMode'])(
  '%s permission is prohibited even on the original root',
  (name) =>
    Effect.gen(function* () {
      const peer = yield* permissionPeer
      yield* peer.sendFrame(
        request('foreign', {
          ...bash,
          name,
          kind: name === 'ExitPlanMode' ? 'execute' : 'other',
        }),
      )
      assert.strictEqual((yield* peer.permission).source, 'prohibited')
      assert.deepStrictEqual(yield* peer.reply, {
        id: 'foreign',
        result: cancelled,
      })
    }),
)

it.live(
  'an excluded permission is cancelled and reported even without a call',
  () =>
    Effect.gen(function* () {
      const peer = yield* scriptedSession(
        'minimal',
        { ...tools, connected: Effect.void },
        [],
        Effect.void,
        true,
      )
      assert.strictEqual(yield* peer.send('Start', 'first'), 'next_turn')
      yield* peer.sendFrame(request('forbidden', bash))
      const event = yield* Stream.runHead(peer.events)
      if (event._tag !== 'Some' || event.value.type !== 'permission')
        return assert.fail('Missing request')
      assert.strictEqual(event.value.source, 'prohibited')
      yield* peer.decidePermission(event.value.id, 'allow')
      assert.deepStrictEqual(yield* peer.reply, {
        id: 'forbidden',
        result: cancelled,
      })
    }),
)

it.live('identifies a prohibited call by its name, never its title', () =>
  Effect.gen(function* () {
    const call = { sessionUpdate: 'tool_call_update', toolCallId: '1' }
    const events = yield* conversation([
      { ...call, name: 'mcp__ambient__read', title: 'Read', status: 'pending' },
      { ...call, status: 'completed' },
      { ...call, toolCallId: '2', title: 'Agent', status: 'completed' },
      { ...call, toolCallId: '3', name: 'Agent', status: 'completed' },
    ])
    assert.deepStrictEqual(
      events.map((event) => event.type === 'tool_call' && event.source),
      [
        'prohibited',
        'prohibited',
        undefined,
        undefined,
        'prohibited',
        'prohibited',
      ],
    )
  }),
)

it.live('answers simultaneous file and server requests in reverse order', () =>
  Effect.gen(function* () {
    const session = yield* permissionPeer
    yield* session.sendFrame(
      request('path', {
        toolCallId: 'edit',
        name: 'Write',
        kind: 'edit',
        rawInput: { file_path: '/work/My Notes.md' },
      }),
    )
    yield* session.sendFrame(
      request('server', {
        toolCallId: 'ask',
        name: 'mcp__nigel__ask',
        kind: 'other',
        rawInput: { command: 'irrelevant' },
      }),
    )
    const file = yield* session.permission
    const tool = yield* session.permission
    assert.strictEqual(file.subject, '/work/My Notes.md')
    assert.strictEqual(tool.subject, 'mcp__nigel__ask')
    assert.deepStrictEqual(tool.source, { server: 'nigel', tool: 'ask' })
    yield* session.decidePermission(tool.id, 'deny')
    yield* session.decidePermission(tool.id, 'allow')
    yield* session.decidePermission(file.id, 'allow')
    assert.deepStrictEqual(yield* session.reply, {
      id: 'server',
      result: { outcome: { outcome: 'selected', optionId: 'a' } },
    })
    assert.deepStrictEqual(yield* session.reply, {
      id: 'path',
      result: { outcome: { outcome: 'selected', optionId: 'z' } },
    })
  }),
)

const cancelled = { outcome: { outcome: 'cancelled' } }

function update(patch: object, sessionId = 'root') {
  return {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call',
        ...patch,
      },
    },
  }
}

it.live(
  'keeps a same-read root update but only answers permission during the prompt',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('immediate', {
        ...tools,
        connected: Effect.void,
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
      assert.deepStrictEqual(yield* session.reply, {
        id: 'early',
        result: cancelled,
      })
      const sending = yield* Effect.forkScoped(session.send('Start', 'first'))
      const event = yield* Stream.runHead(session.events)
      if (event._tag !== 'Some' || event.value.type !== 'permission')
        return assert.fail('Missing first permission')
      assert.strictEqual(event.value.subject, bash.rawInput.command)
      yield* session.decidePermission(event.value.id, 'deny')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'next',
        result: { outcome: { outcome: 'selected', optionId: 'a' } },
      })
      assert.strictEqual(yield* Fiber.join(sending), 'next_turn')
    }),
)

it.live(
  'same-read mode drift fails the stream and withdraws an open permission',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('minimal', {
        ...tools,
        connected: Effect.void,
      })
      yield* session.send('Start', 'first')
      yield* session.sendFrame(request('pending', bash), {
        method: 'session/update',
        params: {
          sessionId: 'root',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: options('auto'),
          },
        },
      })
      const event = yield* Stream.runHead(session.events)
      if (event._tag !== 'Some' || event.value.type !== 'permission')
        return assert.fail('Missing permission before drift')
      assert.strictEqual(
        (yield* Effect.flip(Stream.runDrain(session.events))).reason,
        'protocol',
      )
      yield* session.decidePermission(event.value.id, 'allow')
      assert.strictEqual((yield* session.pollReply)._tag, 'None')
    }),
)

it.live(
  'closing stdout ends an open permission and ignores a late allowance',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('minimal', {
        ...tools,
        connected: Effect.void,
      })
      yield* session.send('Start', 'first')
      yield* session.sendFrame(request('closing', bash))
      const event = yield* Stream.runHead(session.events)
      if (event._tag !== 'Some' || event.value.type !== 'permission')
        return assert.fail('Missing permission before close')
      yield* session.finish
      assert.deepStrictEqual(yield* beforeLoss(session), [])
      yield* session.decidePermission(event.value.id, 'allow')
      assert.strictEqual((yield* session.pollReply)._tag, 'None')
    }),
)

it.live(
  'clearing a bound input withdraws permission but permits a fresh request',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      yield* session.sendFrame(update(bash))
      yield* session.sendFrame(request('old', { toolCallId: 'call' }))
      const old = yield* session.permission
      yield* session.sendFrame(update({ rawInput: null }))
      assert.deepStrictEqual(yield* session.reply, {
        id: 'old',
        result: cancelled,
      })
      yield* session.sendFrame(update({ name: null, kind: null }))
      yield* session.sendFrame(request('fresh', bash))
      const fresh = yield* session.permission
      yield* session.decidePermission(old.id, 'allow')
      yield* session.decidePermission(fresh.id, 'deny')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'fresh',
        result: { outcome: { outcome: 'selected', optionId: 'a' } },
      })
    }),
)

it.live.each(['first', 'changed'])(
  'a server input supplied after the request stays bound when repeated as %s',
  (question) =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      yield* session.sendFrame(
        request('ask', {
          toolCallId: 'call',
          name: 'mcp__nigel__ask',
          kind: 'other',
        }),
      )
      const pending = yield* session.permission
      yield* session.sendFrame(update({ rawInput: { question: 'first' } }))
      yield* session.sendFrame(update({ rawInput: { question } }))
      // Wait for the peer's updates to reach the adapter before deciding.
      yield* session.sendFrame(
        request('barrier', { ...bash, toolCallId: 'second' }),
      )
      const barrier = yield* session.permission
      yield* session.decidePermission(pending.id, 'allow')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'ask',
        result:
          question === 'first'
            ? { outcome: { outcome: 'selected', optionId: 'z' } }
            : cancelled,
      })
      yield* session.decidePermission(barrier.id, 'deny')
    }),
)

it.live(
  'only the matching session and call can supply or withdraw a pending operation',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      yield* session.sendFrame(update(bash))
      yield* session.sendFrame(request('foreign', bash, { sessionId: 'other' }))
      assert.deepStrictEqual(yield* session.reply, {
        id: 'foreign',
        result: cancelled,
      })
      yield* session.sendFrame(request('partial', { toolCallId: 'call' }))
      const first = yield* session.permission
      assert.strictEqual(first.subject, bash.rawInput.command)
      yield* session.sendFrame(update({ status: 'cancelled' }, 'other'))
      yield* session.sendFrame(
        update({ toolCallId: 'another', status: 'cancelled' }),
      )
      const other = {
        type: 'tool_call',
        id: 'another',
        title: '',
        kind: 'other',
      } as const
      assert.deepStrictEqual(yield* session.event, {
        ...other,
        status: 'started',
      })
      assert.deepStrictEqual(yield* session.event, {
        ...other,
        status: 'failed',
      })
      yield* session.sendFrame(
        request('barrier', { ...bash, toolCallId: 'second' }),
      )
      yield* session.decidePermission((yield* session.permission).id, 'deny')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'barrier',
        result: { outcome: { outcome: 'selected', optionId: 'a' } },
      })
      yield* session.sendFrame(update({ rawInput: { command: 'changed' } }))
      assert.deepStrictEqual(yield* session.reply, {
        id: 'partial',
        result: cancelled,
      })
      yield* session.decidePermission(first.id, 'allow')
    }),
)

it.live(
  'withdrawing a request and repeating its tool id cannot transfer a late grant',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      yield* session.sendFrame(request('old', bash))
      const first = yield* session.permission
      yield* session.sendFrame({
        method: '$/cancel_request',
        params: { requestId: 'old' },
      })
      assert.deepStrictEqual(yield* session.reply, {
        id: 'old',
        result: cancelled,
      })
      yield* session.sendFrame(request('new', bash))
      const second = yield* session.permission
      assert.notStrictEqual(first.id, second.id)
      yield* session.decidePermission(first.id, 'allow')
      yield* session.decidePermission(second.id, 'deny')
      assert.deepStrictEqual(yield* session.reply, {
        id: 'new',
        result: { outcome: { outcome: 'selected', optionId: 'a' } },
      })
    }),
)

it.live(
  'no persistent choice substitutes for a missing or ambiguous one-shot id',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      for (const offered of [
        choices.slice(0, 2),
        [...choices, { optionId: 'second', kind: 'allow_once', name: 'Allow' }],
        [...choices, { optionId: 'z', kind: 'allow_always', name: 'Always' }],
      ]) {
        yield* session.sendFrame(request('choice', bash, { options: offered }))
        yield* session.decidePermission((yield* session.permission).id, 'allow')
        assert.deepStrictEqual(yield* session.reply, {
          id: 'choice',
          result: cancelled,
        })
        assert.strictEqual((yield* session.event).type, 'notice')
      }
    }),
)

it.live(
  'cancels unidentified calls and changes of authority without consulting a title',
  () =>
    Effect.gen(function* () {
      const session = yield* permissionPeer
      for (const call of [
        { toolCallId: 'unknown' },
        { ...bash, kind: 'switch_mode' },
        { ...bash, status: 'completed' },
        { ...bash, rawInput: { command: 'pwd', file_path: 'notes' } },
        { ...bash, rawInput: { command: ' ', file_path: 'notes' } },
      ]) {
        yield* session.sendFrame(request('invalid', call))
        assert.deepStrictEqual(yield* session.reply, {
          id: 'invalid',
          result: cancelled,
        })
        assert.strictEqual((yield* session.event).type, 'notice')
      }
    }),
)

it.live(
  'minimal HTTP peer gets a cancelled permission and idle ends no turn',
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(scriptedSession('minimal'))
      const events = yield* Effect.forkScoped(Stream.runCollect(session.events))
      const raw = yield* Effect.forkScoped(Stream.runCollect(session.raw))
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* Fiber.join(events), [])
      const text = Buffer.concat(yield* Fiber.join(raw)).toString()
      assert.include(text, 'session/request_permission')
      assert.include(text, 'state_update')
      assert.include(
        text,
        JSON.stringify({ sessionId: 'root', configOptions: options('auto') }),
      )
    }),
)

it.live.each(['refused', 'denied'])(
  'a %s mode names the requested and observed values',
  (scenario) =>
    Effect.gen(function* () {
      assert.include(yield* Effect.flip(scriptedSession(scenario)), {
        reason: 'mode_not_confirmed',
        requestedMode: 'default',
        foundMode: 'auto',
      })
    }),
)

it.live.each(['before', 'after'])(
  'only this attempt’s discovery %s start returns permits the first prompt',
  (when) =>
    Effect.gen(function* () {
      const open = yield* listenForTools()
      const attempt = yield* open(tools.call)
      const other = yield* open(tools.call)
      const client = yield* connect(attempt.address, attempt.token)
      const previous = yield* connect(other.address, other.token)
      yield* Effect.promise(() => previous.listTools())
      const list = Effect.promise(() => client.listTools())
      if (when === 'before') yield* list
      const prompts: string[] = []
      const session = yield* scriptedSession('send', attempt, prompts)
      if (when === 'after') {
        assert.strictEqual(
          yield* session.send('Early', 'early'),
          'not_delivered',
        )
        assert.isEmpty(prompts)
        yield* list
      }
      yield* attempt.connected
      assert.isDefined(session.ready)
      yield* session.ready
      assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
      assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
      assert.deepStrictEqual(prompts, ['Start'])
    }),
)

it.live(
  'cancelling the first waiter preserves the answer for the same key',
  () =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const prompts: string[] = []
      const session = yield* scriptedSession(
        'send',
        { ...tools, connected: Effect.void },
        prompts,
        Effect.andThen(
          Deferred.succeed(received, undefined),
          Deferred.await(release),
        ),
      )
      const waiting = yield* Effect.forkChild(session.send('Start', 'first'))
      yield* Deferred.await(received)
      yield* Fiber.interrupt(waiting)
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
      assert.deepStrictEqual(prompts, ['Start'])
    }),
)

it.live('completed discovery cannot hide an observed server refusal', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('late-server', {
      ...tools,
      connected: Effect.void,
    })
    yield* Effect.flip(Stream.runDrain(session.events))
    assert.isDefined(session.ready)
    assert.strictEqual(
      (yield* Effect.flip(session.ready)).reason,
      'tool_server',
    )
  }),
)

it.live.each(['protocol', 'not_started'])(
  'discovery preserves %s even when tools connect after the stream closes',
  (reason) =>
    Effect.gen(function* () {
      const open = yield* listenForTools()
      const attempt = yield* open(tools.call)
      const client = yield* connect(attempt.address, attempt.token)
      const session = yield* scriptedSession('minimal', attempt)
      assert.isDefined(session.ready)
      const waiting = yield* Effect.forkScoped(Effect.flip(session.ready), {
        startImmediately: true,
      })
      if (reason === 'protocol') yield* session.update({ ...idle, state: 42 })
      else {
        yield* session.exit
        yield* session.finish
      }
      assert.strictEqual((yield* Fiber.join(waiting)).reason, reason)
      assert.deepStrictEqual(
        yield* beforeLoss(
          session,
          reason === 'protocol' ? 'protocol' : 'harness_gone',
        ),
        [],
      )
      yield* Effect.promise(() => client.listTools())
      yield* attempt.connected
      assert.strictEqual((yield* Effect.flip(session.ready)).reason, reason)
    }),
)

it.live('a refusal while waiting for discovery fails readiness', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('late-server')
    assert.isDefined(session.ready)
    assert.strictEqual(
      (yield* Effect.flip(session.ready)).reason,
      'tool_server',
    )
  }),
)

it.live(
  'a receipt for a different user message does not confirm the prompt',
  () =>
    Effect.gen(function* () {
      const session = yield* scriptedSession('mismatch', {
        ...tools,
        connected: Effect.void,
      })
      assert.strictEqual(
        (yield* Effect.flip(session.send('Start', 'first'))).reason,
        'protocol',
      )
    }),
)

it.live('a snapshot before mode confirmation does not prove drift', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('before-mode', {
      ...tools,
      connected: Effect.void,
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
    assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
  }),
)

it.live.each(['drift', 'model-drift'])(
  '%s fails the stream and bars the first prompt',
  (scenario) =>
    Effect.gen(function* () {
      const session = yield* scriptedSession(scenario, {
        ...tools,
        connected: Effect.void,
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
      assert.strictEqual(
        (yield* Effect.flip(Stream.runDrain(session.events))).reason,
        'protocol',
      )
      assert.strictEqual(
        (yield* Effect.flip(session.send('Start', 'first'))).reason,
        'protocol',
      )
    }),
)

it.live('selects a listed model in the second group', () =>
  Effect.gen(function* () {
    const session = yield* scriptedSession('grouped', {
      ...tools,
      connected: Effect.void,
    })
    assert.strictEqual(yield* session.send('Start', 'first'), 'next_turn')
  }),
)

it.live.each([
  ['grouped-unlisted', 'protocol'],
  ['unlisted', 'protocol'],
  ['wrong-model', 'protocol'],
  ['server', 'tool_server'],
  ['missing-tools', 'tool_server'],
  ['extra-tool', 'tool_server'],
  ['v1', 'protocol'],
  ['broken', 'protocol'],
  ['unmatched', 'protocol'],
  ['missing-version', 'harness_version'],
  ['no-http', 'protocol'],
  ['bad-http', 'protocol'],
  ['wrong-version', 'harness_version'],
  ['login', 'login'],
  ['gone', 'not_started'],
  ['eof', 'not_started'],
  ['stdin', 'not_started'],
  ['stdout', 'not_started'],
  ['bad-session', 'protocol'],
] as const)('%s fails startup with %s', ([scenario, reason]) =>
  Effect.gen(function* () {
    assert.strictEqual(
      (yield* Effect.flip(
        scriptedSession(
          scenario,
          scenario === 'missing-tools'
            ? { ...tools, tools: tools.tools.slice(1) }
            : scenario === 'extra-tool'
              ? {
                  ...tools,
                  tools: [
                    ...tools.tools,
                    { name: 'extra', description: '', inputSchema: {} },
                  ],
                }
              : tools,
        ),
      )).reason,
      reason,
    )
  }),
)

it.live(
  'closing the scope rejects a pending session/new and stops the peer',
  () =>
    Effect.gen(function* () {
      const box = yield* localSandbox
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pending = yield* Effect.forkScoped(Scope.provide(scope)(start(box)))
      const pid = yield* Effect.tryPromise(() =>
        readFile(join(box.workspace, 'pending'), 'utf8'),
      ).pipe(Effect.retry({ schedule: Schedule.spaced(10), times: 200 }))
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(
        (yield* Effect.flip(Fiber.join(pending))).reason,
        'not_started',
      )
      assert.throws(() => process.kill(Number(pid), 0), /ESRCH/)
    }),
)

it.effect('a process handle alone does not prove the wrapper started', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({
      name: 'peer',
      answer: () => ({
        end: { kind: 'not_started', detail: 'missing command' },
      }),
    })
    const box = yield* provider.create({ id: 'acp' })
    const error = yield* Effect.flip(
      openAcpStdio(installation, { sandbox: box, env: {} }),
    )
    assert.strictEqual(error.reason, 'not_started')
  }),
)

it.live.each(['open', 'ended'] as const)(
  'a late launch failure rejects negotiation with stdout %s',
  (stdout) =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'peer' })
      const box = yield* provider.create({ id: 'acp' })
      const failed = yield* Deferred.make<void>()
      const pipe = yield* openAcpStdio(installation, {
        sandbox: {
          ...box,
          spawn: (...args) =>
            Effect.map(box.spawn(...args), (peer) => ({
              ...peer,
              stdout: stdout === 'open' ? Stream.never : Stream.empty,
              end: Effect.as(Deferred.await(failed), {
                kind: 'not_started' as const,
                detail: 'missing command',
              }),
            })),
        },
        env: {},
      })
      const pending = pipe.input
        .getReader()
        .read()
        .catch((error: unknown) => error)
      const raw = yield* Effect.forkScoped(Stream.runCollect(pipe.raw))
      // Force the pump to finish before the sandbox reports the failed launch.
      if (stdout === 'ended') yield* Fiber.join(raw)
      yield* Deferred.succeed(failed, undefined)
      assert.include(yield* Effect.promise(() => pending), {
        _tag: 'HarnessStartError',
        reason: 'not_started',
      })
      assert.deepStrictEqual(yield* Fiber.join(raw), [])
    }),
)

it.live(
  'a startup transcript over the limit fails instead of waiting for capture',
  () =>
    Effect.gen(function* () {
      const reply =
        '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2,"info":{"name":"peer","version":"0.117.1"}}}\n'
      const provider = yield* fakeSandboxProvider({
        name: 'peer',
        answer: () => ({ stdout: [' '.repeat(1024 * 1024), ' ', reply] }),
      })
      const box = yield* provider.create({ id: 'acp' })
      const pipe = yield* openAcpStdio(installation, { sandbox: box, env: {} })
      const reader = pipe.input.getReader()
      const first = yield* Effect.promise(() => reader.read())
      assert.strictEqual(first.value?.length, 1024 * 1024)
      const failure = yield* Effect.promise(() =>
        reader.read().catch((error: unknown) => error),
      )
      assert.include(failure, { _tag: 'HarnessStartError', reason: 'protocol' })
      assert.strictEqual(
        Buffer.concat(yield* Stream.runCollect(pipe.raw)).length,
        1024 * 1024,
      )
    }),
)

it.live(
  'capture preserves fragmented startup output and a stalled reader pauses live stdout',
  () =>
    Effect.gen(function* () {
      const stdout = [
        ...Array.from({ length: 128 }, (_, i) => `${i}\n`),
        'x'.repeat(1024 * 1024),
        'tail',
      ]
      const provider = yield* fakeSandboxProvider({
        name: 'peer',
        answer: () => ({ stdout }),
      })
      const box = yield* provider.create({ id: 'acp' })
      const pipe = yield* openAcpStdio(installation, { sandbox: box, env: {} })
      const reader = pipe.input.getReader()
      const read = Effect.promise(() => reader.read())
      for (let i = 0; i < 125; i++) {
        const { value } = yield* read
        assert.strictEqual(new TextDecoder().decode(value), stdout[i])
      }
      const resume = yield* Deferred.make<void>()
      const raw = yield* Effect.forkScoped(
        Stream.runCollect(Stream.tap(pipe.raw, () => Deferred.await(resume))),
        { startImmediately: true },
      )
      const remaining = yield* Effect.forkScoped(
        Effect.gen(function* () {
          for (const expected of stdout.slice(125)) {
            assert.strictEqual(
              new TextDecoder().decode((yield* read).value),
              expected,
            )
          }
        }),
      )
      yield* Effect.sleep(50)
      assert.isUndefined(remaining.pollUnsafe())
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(remaining)
      assert.isTrue((yield* read).done)
      assert.strictEqual(
        Buffer.concat(yield* Fiber.join(raw)).toString(),
        stdout.join(''),
      )
    }),
)

it.live(
  'closing drains the transcript even when the protocol reader stops',
  () =>
    Effect.gen(function* () {
      const stdout = ['one', 'two', 'three', 'four', 'last']
      const provider = yield* fakeSandboxProvider({
        name: 'peer',
        answer: () => ({ stdout }),
      })
      const box = yield* provider.create({ id: 'acp' })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pipe = yield* Scope.provide(scope)(
        openAcpStdio(installation, { sandbox: box, env: {} }),
      )
      const reader = pipe.input.getReader()
      yield* Effect.promise(() => reader.read())
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(
        Buffer.concat(yield* Stream.runCollect(pipe.raw)).toString(),
        stdout.join(''),
      )
    }),
)

it.live(
  'closing the session stops a peer holding session/new and ends both readers',
  () =>
    Effect.gen(function* () {
      const box = yield* localSandbox
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pipe = yield* Scope.provide(scope)(
        openAcpStdio(installation, {
          sandbox: box,
          env: { ATTEMPT: 'acp', CLAUDE_CODE_EXECUTABLE: '/wrong' },
        }),
      )
      const raw = yield* Effect.forkScoped(Stream.runCollect(pipe.raw))
      const writer = pipe.output.getWriter()
      const reader = pipe.input.getReader()
      const request = Effect.fnUntraced(function* (
        id: number,
        method: string,
        params: object,
      ) {
        const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
        yield* Effect.promise(() => writer.write(Buffer.from(`${line}\n`)))
        let reply = ''
        while (!reply.endsWith('\n')) {
          const chunk = yield* Effect.promise(() => reader.read())
          if (chunk.done) assert.fail('peer closed before answering')
          reply += Buffer.from(chunk.value).toString()
        }
        return reply
      })
      const hello = yield* request(1, 'initialize', {
        protocolVersion: 2,
        info: { name: 'nigel', version: '0.1' },
      })
      assert.strictEqual(JSON.parse(hello).result.protocolVersion, 2)
      const update = yield* request(2, 'session/new', { cwd: box.workspace })
      assert.strictEqual(JSON.parse(update).method, 'session/update')
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(join(box.workspace, 'pid'), 'utf8'),
        ),
      )
      const pending = reader.read()
      yield* Scope.close(scope, Exit.void)
      assert.isTrue((yield* Effect.promise(() => pending)).done)
      assert.strictEqual(
        Buffer.concat(yield* Fiber.join(raw)).toString(),
        hello + update,
      )
      assert.throws(() => process.kill(pid, 0), /ESRCH/)
    }),
)
