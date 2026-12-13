import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Layer, Metric, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type { HarnessAdapter } from '../../src/harness/types.ts'
import { HarnessAdapters, SandboxProviders } from '../../src/runner/plugins.ts'
import type { Dispatch } from '../../src/runs/admission.ts'
import type { Claim } from '../../src/runs/claim.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import type { Process } from '../../src/sandbox/types.ts'

const launch: Dispatch = (_, start) => start()

it.effect(
  'looks up plug-ins and names only advertised versions in a claim',
  () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const adapters = yield* HarnessAdapters
        const providers = yield* SandboxProviders
        const claim: Claim = {
          runner: 'one',
          providers: providers.providers,
          harnesses: adapters.harnesses,
        }
        assert.deepStrictEqual(claim, {
          runner: 'one',
          providers: ['a', 'b'],
          harnesses: { x: ['1', '2'] },
        })
        assert.strictEqual((yield* adapters.get('y')).name, 'y')
        assert.strictEqual((yield* providers.get('b')).name, 'b')
      }).pipe(
        Effect.provide(
          Layer.merge(
            HarnessAdapters.layer([
              yield* fakeHarnessAdapter({
                name: 'x',
                versions: ['1', '2'],
                script: () => [],
              }),
              yield* fakeHarnessAdapter({ name: 'y', script: () => [] }),
              yield* fakeHarnessAdapter({
                name: 'z',
                versions: [],
                script: () => [],
              }),
            ]),
            SandboxProviders.layer([
              yield* fakeSandboxProvider({ name: 'a' }),
              yield* fakeSandboxProvider({ name: 'b' }),
            ]),
          ),
        ),
      )
    }),
)

it.effect(
  'names a duplicate at construction and a missing plug-in at lookup',
  () =>
    Effect.gen(function* () {
      const adapter = yield* fakeHarnessAdapter({ name: 'x', script: () => [] })
      const provider = yield* fakeSandboxProvider({ name: 'x' })
      const adapters = yield* HarnessAdapters.fromList([adapter])
      const providers = yield* SandboxProviders.fromList([provider])
      for (const error of [
        yield* Effect.flip(HarnessAdapters.fromList([adapter, adapter])),
        yield* Effect.flip(SandboxProviders.fromList([provider, provider])),
      ])
        assert.include(error, { _tag: 'DuplicatePlugin', plugin: 'x' })
      for (const error of [
        yield* Effect.flip(adapters.get('constructor')),
        yield* Effect.flip(providers.get('constructor')),
      ]) {
        assert.include(error, { _tag: 'MissingPlugin', plugin: 'constructor' })
      }
    }),
)

const provider = Effect.fnUntraced(function* (cleanup: Effect.Effect<void>) {
  const fake = yield* fakeSandboxProvider({
    name: 'fake',
    cleanup,
    answer: () => ({ takes: '1 minute' }),
  })
  const providers = yield* SandboxProviders.fromList([fake])
  return yield* providers.get('fake')
})

const closeAfter = Effect.fnUntraced(function* (
  scope: Scope.Closeable,
  ms: number,
  running?: Fiber.Fiber<unknown, unknown>,
) {
  const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
  yield* TestClock.adjust(ms - 1)
  assert.isUndefined(running?.pollUnsafe())
  assert.isUndefined(closing.pollUnsafe())
  yield* TestClock.adjust(1)
  yield* Fiber.join(closing)
})

it.effect(
  'waits for provider cleanup that finishes just before the limit',
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const fake = yield* provider(Effect.sleep(14_999))
      const sandbox = yield* Scope.provide(scope)(
        fake.create(launch, { id: 'one' }),
      )
      yield* closeAfter(scope, 14_999)
      assert.isTrue(yield* sandbox.cleanedUp)
      assert.deepStrictEqual(yield* sandbox.ended, { reason: 'destroyed' })
    }),
)

it.effect(
  'gives up after 15 seconds and ends every sandbox process even in other scopes',
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const fake = yield* provider(Effect.never)
      const sandbox = yield* Scope.provide(scope)(
        fake.create(launch, { id: 'one' }),
      )
      const a = yield* sandbox.spawn(['a'], { env: {} })
      const b = yield* sandbox.spawn(['b'], { env: {} })
      const ends = yield* Effect.forkChild(
        Effect.all([a.end, b.end], { concurrency: 'unbounded' }),
      )
      yield* closeAfter(scope, 15_000, ends)
      assert.isFalse(yield* sandbox.cleanedUp)
      for (const end of yield* Fiber.join(ends))
        assert.deepStrictEqual(end, {
          kind: 'signaled',
          signal: 'SIGKILL',
        })
    }),
)

it.effect(
  'gives up on a session after 15 seconds and ends only its processes',
  () =>
    Effect.gen(function* () {
      const sandbox = yield* (yield* provider(Effect.void)).create(launch, {
        id: 'one',
      })
      const other = yield* sandbox.spawn(['other'], { env: {} })
      const unrelated = yield* Effect.forkChild(other.end)
      const started = yield* Deferred.make<Process>()
      const fake = yield* fakeHarnessAdapter({
        script: () => [],
        cleanup: Effect.never,
      })
      const spawning: HarnessAdapter = {
        ...fake,
        start: Effect.fnUntraced(function* (spec) {
          const session = yield* fake.start(spec)
          const process = yield* Effect.orDie(
            spec.sandbox.spawn(['session'], { env: {} }),
          )
          yield* Deferred.succeed(started, process)
          return session
        }),
      }
      const adapters = yield* HarnessAdapters.fromList([spawning])
      const adapter = yield* adapters.get('fake')
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(
        adapter.start(launch, {
          sandbox,
          instructions: '',
          delegation: false,
          env: {},
          tools: {
            address: '',
            token: '',
            tools: [],
            connected: Effect.never,
            call: () => Effect.die('unexpected call'),
          },
        }),
      )
      const end = yield* Effect.forkChild((yield* Deferred.await(started)).end)
      yield* closeAfter(scope, 15_000, end)
      assert.isFalse(yield* session.cleanedUp)
      assert.deepStrictEqual(yield* Fiber.join(end), {
        kind: 'signaled',
        signal: 'SIGKILL',
      })
      assert.isUndefined(unrelated.pollUnsafe())
      yield* sandbox.spawn(['later'], { env: {} })
    }),
)

for (const separate of [false, true, 'earlier'] as const) {
  it.effect(
    separate === 'earlier'
      ? 'a previous spawn timeout does not time out the owner cleanup sample'
      : separate
        ? 'an owner closing during a stalled spawn close waits for the same stop'
        : 'bounds the wait for a stalled process after the provider times out',
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const stopping = yield* Deferred.make<void>()
        const fake = yield* fakeSandboxProvider({
          name: 'slow',
          cleanup: separate ? Effect.void : Effect.never,
        })
        const providers = yield* SandboxProviders.fromList([
          {
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: Effect.fnUntraced(function* (command, options) {
                  yield* Effect.addFinalizer(() =>
                    Effect.andThen(
                      Deferred.succeed(stopping, undefined),
                      Deferred.await(release),
                    ),
                  )
                  return yield* sandbox.spawn(command, options)
                }),
              })),
          },
        ])
        const scope = yield* Scope.make()
        const slow = yield* providers.get('slow')
        const sandbox = yield* Scope.provide(scope)(
          slow.create(launch, { id: 'one' }),
        )
        const spawnScope = separate ? yield* Scope.make() : scope
        yield* Scope.provide(spawnScope)(sandbox.spawn(['slow'], { env: {} }))
        const closing = yield* Effect.forkChild(
          Scope.close(spawnScope, Exit.void),
        )
        if (!separate) yield* TestClock.adjust(15_000)
        yield* Deferred.await(stopping)
        if (separate === 'earlier') {
          yield* TestClock.adjust(15_000)
          yield* Fiber.join(closing)
          yield* Deferred.succeed(release, undefined)
          yield* Scope.close(scope, Exit.void)
          assert.isFalse(yield* sandbox.cleanedUp)
          const sample = (yield* Metric.snapshot).find(
            (m) => m.attributes?.operation === 'sandbox_cleanup',
          )
          assert.strictEqual(sample?.attributes?.outcome, 'success')
          assert.deepInclude(sample?.state, { count: 1, sum: 0 })
          return
        }
        const ownerClosing = separate
          ? yield* Effect.forkChild(Scope.close(scope, Exit.void))
          : closing
        yield* TestClock.adjust(14_999)
        const early = ownerClosing.pollUnsafe()
        assert.isUndefined(closing.pollUnsafe())
        yield* TestClock.adjust(1)
        const result = closing.pollUnsafe()
        yield* Deferred.succeed(release, undefined)
        assert.isUndefined(early)
        assert.isDefined(result)
        yield* Fiber.join(closing)
        yield* Fiber.join(ownerClosing)
        assert.isFalse(yield* sandbox.cleanedUp)
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  )
}

it.effect(
  'shutdown waits for an in-flight spawn to register and finish its stop',
  () =>
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>()
      const register = yield* Deferred.make<void>()
      const stopping = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const fake = yield* fakeSandboxProvider({ name: 'slow' })
      const providers = yield* SandboxProviders.fromList([
        {
          ...fake,
          create: (spec) =>
            Effect.map(fake.create(spec), (sandbox) => ({
              ...sandbox,
              spawn: Effect.fnUntraced(function* (command, options) {
                const process = yield* sandbox.spawn(command, options)
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(register, undefined),
                )
                yield* Deferred.succeed(starting, undefined)
                yield* Deferred.await(register)
                yield* Effect.addFinalizer(() =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(stopping, undefined)
                    yield* Deferred.await(release)
                    yield* Deferred.succeed(stopped, undefined)
                  }),
                )
                return process
              }, Effect.uninterruptible),
            })),
        },
      ])
      const scope = yield* Scope.make()
      const slow = yield* providers.get('slow')
      const sandbox = yield* Scope.provide(scope)(
        slow.create(launch, { id: 'one' }),
      )
      const spawning = yield* Effect.forkChild(
        sandbox.spawn(['slow'], { env: {} }),
      )
      yield* Deferred.await(starting)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* sandbox.ended
      yield* Deferred.await(stopping)
      const wait = yield* Effect.forkChild(
        Effect.timeoutOption(Fiber.await(closing), 200),
      )
      yield* TestClock.adjust(200)
      yield* Fiber.join(wait)
      const early = closing.pollUnsafe()
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(spawning)
      assert.isUndefined(early)
      yield* Fiber.join(closing)
      assert.isTrue(yield* Deferred.isDone(stopped))
      assert.isTrue(yield* sandbox.cleanedUp)
    }),
)
