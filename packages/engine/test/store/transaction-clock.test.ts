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
  // Live time: the test sleeps on the server, which the test clock does not
  // move.
  it.live('is the time of the call, and not the begin of the transaction', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const clock = yield* TransactionClock
      const { begun, at, after } = yield* app.transaction((tx) =>
        Effect.gen(function* () {
          const [begun] = yield* tx.query('select now() as at')
          yield* tx.query('select pg_sleep(0.2)')
          const at = yield* clock.time(tx)
          const [after] = yield* tx.query('select clock_timestamp() as at')
          return { begun: millis(begun), at, after: millis(after) }
        }),
      )
      assert.isAtLeast(DateTime.toEpochMillis(at) - begun, 200)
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
          // Real time passes on the server, and the time stays.
          yield* tx.query('select pg_sleep(0.05)')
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
