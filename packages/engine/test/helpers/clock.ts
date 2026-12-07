import { DateTime, Layer } from 'effect'
import { TransactionClock } from '../../src/store/transaction-clock.ts'

/**
 * The time of a test: it reads the `Clock` of Effect, which `it.effect`
 * provides as the `TestClock`. The time moves only when the test moves it,
 * and the database never contradicts it, because nothing asks the database.
 */
export const testTransactionClock = Layer.succeed(
  TransactionClock,
  TransactionClock.of({ time: () => DateTime.now }),
)
