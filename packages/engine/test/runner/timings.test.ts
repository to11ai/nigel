import { assert, it } from '@effect/vitest'
import { Clock, Effect, Metric } from 'effect'
import { TestClock } from 'effect/testing'
import { turnTimings } from '../../src/runner/timings.ts'
import { defaults } from '../../src/store/defaults.ts'

it.effect(
  'output from a skipped turn cannot start the next output sample',
  () =>
    Effect.gen(function* () {
      const timings = turnTimings(yield* Clock.Clock, true)
      const skipped = defaults.runner.timedTurns + 1
      for (let n = 1; n <= skipped; n++) yield* timings.send(n)('next_turn')
      yield* timings.finish('success', 1)
      yield* timings.send(skipped + 1)('next_turn')
      for (let n = 2; n < skipped; n++) yield* timings.finish('success', n)
      yield* TestClock.adjust(100)
      timings.output(skipped - 1)
      yield* timings.finish('success', skipped)
      yield* TestClock.adjust(400)
      timings.output(skipped)
      yield* timings.finish('success', skipped + 1)
      const output = (yield* Metric.snapshot).find(
        (m) =>
          m.attributes?.operation === 'first_output' &&
          m.attributes.outcome === 'success',
      )
      assert.deepInclude(output?.state, { count: 1, sum: 500 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
)
