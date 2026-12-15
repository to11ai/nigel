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
  Scope,
  Sink,
  Stream,
} from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { openAcpStdio } from '../../src/harness/acp-stdio.ts'
import { captureTranscript } from '../../src/runner/capture.ts'
import { maskerOf } from '../../src/runner/step.ts'
import { memoryTranscripts } from '../../src/runner/transcripts.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import {
  type ProcessEnd,
  type Sandbox,
  SandboxError,
} from '../../src/sandbox/types.ts'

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

const start = (box: Sandbox) =>
  startAcpSession(installation, {
    sandbox: box,
    env: { ATTEMPT: 'acp' },
    delegation: false,
    instructions: 'Check',
    tools: {
      address: 'http://localhost/mcp',
      token: 'test',
      tools: [],
      connected: Effect.never,
      call: () => Effect.die('unexpected call'),
    },
  })

const scriptedSession = Effect.fnUntraced(function* (
  scenario: string,
  updates: object[] = [],
) {
  const provider = yield* fakeSandboxProvider({ name: 'peer' })
  const box = yield* provider.create({ id: 'acp' })
  const stdout = yield* Queue.unbounded<Uint8Array, SandboxError | Cause.Done>()
  const end = yield* Deferred.make<ProcessEnd>()
  const received = yield* Deferred.make<void>()
  const send = (frame: object) =>
    Queue.offer(
      stdout,
      Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`),
    )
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
      } else if (id === 'barrier') {
        yield* Deferred.succeed(received, undefined)
      } else if (id === 'permission') {
        assert.deepStrictEqual(result, { outcome: { outcome: 'cancelled' } })
        if (scenario === 'live') {
          yield* send({ id: pending, result: { sessionId: 'root' } })
          yield* send({
            method: 'session/update',
            params: { sessionId: 'child', update: chunk('a', 'child only') },
          })
        }
        for (const update of updates)
          yield* send({
            method: 'session/update',
            params: { sessionId: 'root', update },
          })
        if (scenario !== 'live')
          yield* send({ id: pending, result: { sessionId: 'root' } })
      } else {
        assert.strictEqual(method, 'session/new')
        assert.strictEqual(params.cwd, box.workspace)
        assert.deepStrictEqual(params.mcpServers, [
          {
            type: 'http',
            name: 'nigel',
            url: 'http://localhost/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer test' }],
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
  const session = yield* start({
    ...box,
    spawn: Effect.fnUntraced(function* (...args: Parameters<Sandbox['spawn']>) {
      const peer = yield* box.spawn(...args)
      yield* Effect.addFinalizer(() => Queue.end(stdout))
      return {
        ...peer,
        stdin,
        stdout: Stream.fromQueue(stdout),
        end: Deferred.await(end),
      }
    }),
  })
  return {
    ...session,
    update: (update: object) =>
      send({ method: 'session/update', params: { sessionId: 'root', update } }),
    exit: Effect.andThen(
      Queue.end(stdout),
      Deferred.succeed(end, { kind: 'exited', code: 0 }),
    ),
    // The reply confirms that the SDK dispatched all earlier notifications.
    barrier: Effect.andThen(
      send({
        id: 'barrier',
        method: 'session/request_permission',
        params: {
          sessionId: 'root',
          title: 'Check',
          options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
        },
      }),
      Deferred.await(received),
    ),
  }
})

const text = (text: string) => ({ type: 'text', text })
const chunk = (messageId: string, value: string) => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: text(value),
})
const idle = { sessionUpdate: 'state_update', state: 'idle' }

const conversation = Effect.fnUntraced(function* (updates: object[]) {
  const scope = yield* Scope.fork(yield* Effect.scope)
  const session = yield* Scope.provide(scope)(
    scriptedSession('minimal', updates),
  )
  yield* Scope.close(scope, Exit.void)
  return yield* Stream.runCollect(session.events)
})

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
      yield* Fiber.join(raw)
      assert.deepStrictEqual(yield* Stream.runCollect(session.events), [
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
      yield* session.barrier
      yield* session.exit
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
      const session = yield* Scope.provide(scope)(
        scriptedSession('live', [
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
        ]),
      )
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
      assert.include(text, '"result":{"sessionId":"root"}')
    }),
)

it.live.each([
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
      (yield* Effect.flip(scriptedSession(scenario))).reason,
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
