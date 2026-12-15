import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { startAcpSession } from '../../src/harness/acp.ts'
import { openAcpStdio } from '../../src/harness/acp-stdio.ts'
import type { EngineTools, HarnessEvent } from '../../src/harness/types.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import {
  type ProcessEnd,
  type Sandbox,
  SandboxError,
} from '../../src/sandbox/types.ts'
import { connect } from '../helpers/mcp.ts'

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

const start = (box: Sandbox, engine = tools, model?: string) =>
  startAcpSession(installation, {
    sandbox: box,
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
      ['model', model, ['small', 'large']],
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
) {
  const model = scenario === 'minimal' ? undefined : 'large'
  let current = 'small'
  const provider = yield* fakeSandboxProvider({ name: 'peer' })
  const box = yield* provider.create({ id: 'acp' })
  const stdout = yield* Queue.unbounded<Uint8Array, SandboxError | Cause.Done>()
  const end = yield* Deferred.make<ProcessEnd>()
  const replies = yield* Queue.unbounded<{ id: string; result: unknown }>()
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
              scenario === 'no-http' ? {} : { session: { mcp: { http } } },
          },
        })
      } else if (id === 'permission') {
        assert.deepStrictEqual(result, { outcome: { outcome: 'cancelled' } })
        if (scenario === 'server') yield* refusal
        const created = {
          id: pending,
          result: { sessionId: 'root', configOptions: options('auto') },
        }
        if (scenario === 'immediate')
          yield* send(created, update(bash), request('early', bash))
        else yield* send(created)
      } else if (!method) {
        yield* Queue.offer(replies, { id, result })
        if (id === 'next' && scenario === 'immediate')
          yield* send({ id: pending, result: { messageId: 'one' } })
      } else if (method === 'session/set_config_option') {
        if (params.configId === 'model') {
          assert.deepStrictEqual(params, {
            sessionId: 'root',
            configId: 'model',
            type: 'id',
            value: 'large',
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
      } else if (method === 'session/prompt') {
        prompts.push(params.prompt[0].text)
        assert.deepStrictEqual(params, {
          sessionId: 'root',
          idempotencyKey: 'first',
          prompt: [{ type: 'text', text: 'Start' }],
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
  )
  return {
    ...session,
    sendFrame: send,
    reply: Queue.take(replies),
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
      assert.deepStrictEqual(yield* Stream.runCollect(session.events), [])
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
        { ...bash, name: 'ExitPlanMode' },
        { ...bash, kind: 'switch_mode' },
        { ...bash, status: 'completed' },
        { ...bash, name: 'mcp__nigel__unknown', kind: 'other' },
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

it.live.each([
  ['wrong-model', 'protocol'],
  ['server', 'tool_server'],
  ['missing-tools', 'tool_server'],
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
