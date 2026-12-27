import { Clock, DateTime, Duration, Effect, Fiber, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'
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

// Why start the timer first: a queued receipt must mean the clock can safely advance.
export const observeTimers = Effect.fnUntraced(function* (
  matches: (ms: number) => boolean,
) {
  const clock = yield* Clock.Clock
  const starts = yield* Queue.unbounded<number>()
  const provide = Effect.provideService(Clock.Clock, {
    ...clock,
    sleep: (duration) => {
      const ms = Duration.toMillis(duration)
      const sleep =
        /* virtual timer: preserve the observed service's delay */ clock.sleep(
          duration,
        )
      if (!matches(ms)) return sleep
      return Effect.gen(function* () {
        const timer = yield* Effect.forkChild(sleep, { startImmediately: true })
        yield* Queue.offer(starts, ms)
        yield* Fiber.join(timer)
      })
    },
  })
  return { provide, starts }
})

// The runner schedules its next claim and heartbeat independently, after database work.
export const runnerTicks = Effect.gen(function* () {
  const { provide, starts } = yield* observeTimers((ms) => ms === 1000)
  const tick = Effect.andThen(Queue.takeN(starts, 2), TestClock.adjust(1000))
  return { provide, tick }
})
