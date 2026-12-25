// Why one clock: a decision must reflect the wait for the task lock, on the
// same connection as the change. See docs/internals/transactions.md#time.

import { Context, DateTime, Effect, Layer } from 'effect'
import type { DatabaseError, NoAnswerError, Statements } from './database.ts'

export class TransactionClock extends Context.Service<
  TransactionClock,
  {
    /** The point in time at the moment of the call, on `tx`. */
    time(
      tx: Statements,
    ): Effect.Effect<DateTime.Utc, DatabaseError | NoAnswerError>
  }
>()('@nigel/engine/store/TransactionClock') {
  /**
   * Asks the database with `clock_timestamp()`, which gives the time of the
   * call. Why not the time at which the transaction began: a transaction can
   * wait long for a lock, and a write that waited judges with the time after
   * the wait. Why a service of its own: the clock service of Effect answers
   * without a statement, and it cannot ask on the connection of a transaction.
   */
  static readonly layer = Layer.succeed(
    TransactionClock,
    TransactionClock.of({
      time: (tx) =>
        tx
          .query('select clock_timestamp() as at')
          .pipe(Effect.map(([row]) => DateTime.makeUnsafe(row?.at as Date))),
    }),
  )
}
