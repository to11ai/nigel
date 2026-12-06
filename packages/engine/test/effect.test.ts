import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'

describe('a test that runs an effect', () => {
  it.effect('gets the value that the effect succeeds with', () =>
    Effect.gen(function* () {
      const value = yield* Effect.succeed('acme/api')
      assert.strictEqual(value, 'acme/api')
    }),
  )
})
