import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Schedule, Scope, Stream } from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { openAcpStdio } from '../../src/harness/acp-stdio.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import type { Sandbox } from '../../src/sandbox/types.ts'

const sandbox = Effect.gen(function* () {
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

const start = (scenario: string, box: Sandbox) =>
  startAcpSession(installation, {
    sandbox: box,
    env: { CASE: scenario },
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

it.live(
  'minimal HTTP peer gets a cancelled permission and idle ends no turn',
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const session = yield* Scope.provide(scope)(
        start('minimal', yield* sandbox),
      )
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
  ['bad-session', 'protocol'],
] as const)('%s fails startup with %s', ([scenario, reason]) =>
  Effect.gen(function* () {
    assert.strictEqual(
      (yield* Effect.flip(start(scenario, yield* sandbox))).reason,
      reason,
    )
  }),
)

it.live(
  'closing the scope rejects a pending session/new and stops the peer',
  () =>
    Effect.gen(function* () {
      const box = yield* sandbox
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pending = yield* Effect.forkScoped(
        Scope.provide(scope)(start('pending', box)),
      )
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
      const box = yield* sandbox
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pipe = yield* Scope.provide(scope)(
        openAcpStdio(installation, {
          sandbox: box,
          env: { CASE: 'hold', CLAUDE_CODE_EXECUTABLE: '/wrong' },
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
