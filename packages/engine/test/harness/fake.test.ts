import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type {
  EngineTools,
  HarnessAdapter,
  HarnessEvent,
} from '../../src/harness/types.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'

const tools: EngineTools = {
  address: 'http://localhost',
  token: 'test',
  tools: [],
  connected: Effect.never,
  call: () => Effect.die('unexpected call'),
}

it.effect(
  'starts without a connection and keeps both streams open until the session ends',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const sandbox = yield* provider.create({ id: 'one' })
      const fake = yield* fakeHarnessAdapter({
        script: (turn, message, session) => [
          {
            type: 'say',
            text: `${turn}: ${message}\n${session.env.STAGE} in ${session.config}`,
          },
        ],
      })
      const adapter: HarnessAdapter = fake
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(
        adapter.start({
          sandbox,
          instructions: 'Check',
          env: { STAGE: 'build' },
          tools,
        }),
      )
      assert.deepStrictEqual(fake.record, [
        {
          env: { STAGE: 'build' },
          config: sandbox.config,
          messages: [],
          keys: [],
          ended: false,
        },
      ])
      const raw = yield* Effect.forkScoped(Stream.runCollect(session.raw))
      assert.strictEqual(yield* session.send('go', 'k'), 'next_turn')
      const expected: HarnessEvent[] = [
        { type: 'message', text: `1: go\nbuild in ${sandbox.config}` },
        { type: 'turn_end', reason: 'end', background: [] },
      ]
      const events = yield* Stream.runCollect(Stream.take(session.events, 2))
      assert.deepStrictEqual(events, expected)
      assert.isUndefined(raw.pollUnsafe())
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* Stream.runCollect(session.events), [])
      assert.strictEqual(
        Buffer.concat(yield* Fiber.join(raw)).toString(),
        expected.map((event) => `${JSON.stringify(event)}\n`).join(''),
      )
      assert.deepStrictEqual(fake.record, [
        {
          env: { STAGE: 'build' },
          config: sandbox.config,
          messages: ['go'],
          keys: ['k'],
          ended: true,
        },
      ])
    }),
)

it.effect(
  'declares its capabilities and reports versions only when configured',
  () =>
    Effect.gen(function* () {
      const script = () => []
      const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
        script,
        name: 'acme',
        versions: ['acme@1', 'wrapper@2'],
      })
      assert.strictEqual(adapter.name, 'acme')
      assert.deepStrictEqual(adapter.versions, ['acme@1', 'wrapper@2'])
      assert.strictEqual(adapter.engineTools, 'call')
      assert.strictEqual(adapter.skillsFolder, 'skills')
      assert.deepStrictEqual(adapter.capabilities, {
        resume: false,
        injectMidTurn: false,
        interrupt: true,
        permissionRequests: true,
        usage: true,
        isolatedSettings: true,
        modelRoute: false,
        clientTools: false,
        backgroundList: true,
        compaction: true,
      })
      const plain: HarnessAdapter = yield* fakeHarnessAdapter({ script })
      assert.strictEqual(plain.name, 'fake')
      assert.isUndefined(plain.versions)
    }),
)

it.effect(
  'accepts the prompt before the tool replies and resumes in order even on refusal',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const sandbox = yield* provider.create({ id: 'tools' })
      const called = yield* Deferred.make<{ name: string; args: unknown }>()
      const reply = yield* Deferred.make<void>()
      const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
        script: () => [
          { type: 'say', text: 'checking' },
          { type: 'call', name: 'post_update', args: { text: 'ready' } },
          {
            type: 'tool_call',
            id: 'a',
            kind: 'read',
            title: 'notes',
            subAgent: 'alice',
          },
          {
            type: 'tool_call',
            id: 'b',
            kind: 'edit',
            title: 'draft',
            startOnly: true,
          },
        ],
      })
      const session = yield* adapter.start({
        sandbox,
        instructions: 'Check',
        env: {},
        tools: {
          ...tools,
          call: (name, args) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(called, { name, args })
              yield* Deferred.await(reply)
              return { ok: false, fault: 'limit', message: 'full' } as const
            }),
        },
      })
      assert.strictEqual(yield* session.send('go', 'k'), 'next_turn')
      const events = yield* Effect.forkScoped(
        Stream.runCollect(Stream.take(session.events, 5)),
        { startImmediately: true },
      )
      assert.deepStrictEqual(yield* Deferred.await(called), {
        name: 'post_update',
        args: { text: 'ready' },
      })
      assert.isUndefined(events.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
      assert.deepStrictEqual(yield* Fiber.join(events), [
        { type: 'message', text: 'checking' },
        {
          type: 'tool_call',
          id: 'a',
          kind: 'read',
          title: 'notes',
          subAgent: 'alice',
          status: 'started',
        },
        {
          type: 'tool_call',
          id: 'a',
          kind: 'read',
          title: 'notes',
          subAgent: 'alice',
          status: 'completed',
        },
        {
          type: 'tool_call',
          id: 'b',
          kind: 'edit',
          title: 'draft',
          status: 'started',
        },
        { type: 'turn_end', reason: 'end', background: [] },
      ])
    }),
)

it.effect('an interrupt ends a turn waiting for a tool exactly once', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const sandbox = yield* provider.create({ id: 'cancel' })
    const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
      script: () => [
        { type: 'call', name: 'get_task', args: {} },
        { type: 'say', text: 'too late' },
      ],
    })
    const called = yield* Deferred.make<void>()
    const session = yield* Effect.scoped(
      Effect.gen(function* () {
        const active = yield* adapter.start({
          sandbox,
          instructions: 'Check',
          env: {},
          tools: {
            ...tools,
            call: () =>
              Effect.andThen(Deferred.succeed(called, undefined), Effect.never),
          },
        })
        yield* active.send('go', 'one')
        yield* Deferred.await(called)
        yield* active.interrupt()
        yield* active.interrupt()
        return active
      }),
    )
    assert.deepStrictEqual(yield* Stream.runCollect(session.events), [
      { type: 'turn_end', reason: 'cancelled', background: [] },
    ])
  }),
)
