import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

describe('a test that runs an effect', () => {
  it.effect('gets the value that the effect succeeds with', () =>
    Effect.gen(function* () {
      const value = yield* Effect.succeed('acme/api')
      assert.strictEqual(value, 'acme/api')
    }),
  )

  it.effect('moves the test clock and sees time pass', () =>
    Effect.gen(function* () {
      const before = yield* DateTime.now
      const deadline = yield* Effect.forkChild(Effect.sleep('1 minute'))
      yield* TestClock.adjust('1 minute')
      const after = yield* DateTime.now
      assert.strictEqual(
        DateTime.toEpochMillis(after) - DateTime.toEpochMillis(before),
        60_000,
      )
      // The sleep ends without a minute of real time.
      yield* Fiber.join(deadline)
    }),
  )
})
