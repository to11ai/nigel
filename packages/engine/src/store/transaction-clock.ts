// The time for a decision. It is read inside the transaction that uses it,
// after the lock is taken, on the connection of that transaction. This is the
// one file of the store, the process engine and the runs that reads a clock; a
// guard test holds every other file to that. "Time" in "How the code uses
// Effect" in docs/design/implementation.md says how the time reaches the code.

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
