import { beforeEach } from '@effect/vitest'
import { type Context, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { withStore } from '../helpers/store.ts'

type Store = Effect.Services<ReturnType<Parameters<typeof withStore>[0]>>

// Why: each case starts from a real task that earlier stages advanced.
// Setup runs under the hook limit, not the case's. Effect's beforeEach keeps
// its scope open through the test and closes it in hook cleanup.
export function factoryFixture<A, E>(setup: Effect.Effect<A, E, Store>) {
  let fixture: A
  let services: Context.Context<Store>
  beforeEach(() =>
    Effect.gen(function* () {
      const clock = yield* Layer.build(TestClock.layer())
      yield* withStore(() =>
        Effect.gen(function* () {
          services = yield* Effect.context<Store>()
          fixture = yield* setup
        }),
      ).pipe(Effect.provideContext(clock))
    }),
  )
  return <B, F>(test: (value: A) => Effect.Effect<B, F, Store>) =>
    Effect.provideContext(test(fixture), services)
}
