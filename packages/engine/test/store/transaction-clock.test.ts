import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import type { Row } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { testDatabase } from '../helpers/database.ts'

// A row without a time gives NaN, which no assertion below lets pass.
const millis = (row: Row | undefined) =>
  (row?.at as Date | undefined)?.getTime() ?? Number.NaN

describe('the time in production', () => {
  it.live('is the time of the call, and not the begin of the transaction', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const clock = yield* TransactionClock
      const { before, at, after } = yield* app.transaction((tx) =>
        Effect.gen(function* () {
          const [before] = yield* tx.query('select clock_timestamp() as at')
          const at = yield* clock.time(tx)
          const [after] = yield* tx.query('select clock_timestamp() as at')
          return { before: millis(before), at, after: millis(after) }
        }),
      )
      assert.isAtLeast(DateTime.toEpochMillis(at), before)
      assert.isAtMost(DateTime.toEpochMillis(at), after)
    }).pipe(Effect.provide(TransactionClock.layer)),
  )
})

describe('the time in a test', () => {
  it.effect('moves only when the test moves it, and by exactly that much', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const clock = yield* TransactionClock
      const times = yield* app.transaction((tx) =>
        Effect.gen(function* () {
          const first = yield* clock.time(tx)
          yield* tx.query('select 1')
          const second = yield* clock.time(tx)
          yield* TestClock.adjust('5 seconds')
          const third = yield* clock.time(tx)
          return [first, second, third].map(DateTime.toEpochMillis)
        }),
      )
      assert.deepStrictEqual(times, [0, 0, 5_000])
    }).pipe(Effect.provide(testTransactionClock)),
  )
})
