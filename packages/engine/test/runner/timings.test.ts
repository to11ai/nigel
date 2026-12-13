import { assert, it } from '@effect/vitest'
import { Clock, Effect, Metric } from 'effect'
import { TestClock } from 'effect/testing'
import { turnTimings } from '../../src/runner/timings.ts'
import { defaults } from '../../src/store/defaults.ts'

it.effect.each(['during_turn', 'not_delivered'] as const)(
  'a %s receipt during interrupt cancellation rules out a separate turn',
  (way) =>
    Effect.gen(function* () {
      const timings = turnTimings(yield* Clock.Clock, true)
      yield* timings.send(1)('next_turn')
      const receipt = timings.send(2)
      timings.interrupt()
      yield* TestClock.adjust(15000)
      yield* timings.interruptDeadline()
      yield* TestClock.adjust(1000)
      yield* receipt(way)
      yield* timings.finish('forced')
      for (const operation of ['turn', 'first_output']) {
        const samples = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === operation,
        )
        assert.lengthOf(samples, 1)
        assert.deepInclude(samples[0]?.state, { count: 1, sum: 15000 })
      }
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
)

it.effect.each([
  ['idle', 'early'],
  ['deadline', 'early'],
  ['idle', 'late'],
  ['deadline', 'late'],
])(
  'an interrupt belongs to the latest accepted turn: %s with %s receipt',
  ([end, receipt]) =>
    Effect.gen(function* () {
      const timings = turnTimings(yield* Clock.Clock, true)
      yield* timings.send(1)('next_turn')
      yield* TestClock.adjust(100)
      const confirm = timings.send(2)
      if (receipt === 'late') timings.interrupt()
      yield* confirm('next_turn')
      yield* timings.send(3)('during_turn')
      timings.send(4)
      if (receipt === 'early') timings.interrupt()
      yield* TestClock.adjust(200)
      if (end === 'idle') yield* timings.finish('success', 1)
      yield* TestClock.adjust(500)
      if (end === 'idle') yield* timings.finish('success', 3)
      else {
        yield* timings.interruptDeadline()
        yield* timings.finish('forced')
      }
      const metrics = yield* Metric.snapshot
      const sample = (operation: string, outcome: string) =>
        metrics.find(
          (m) =>
            m.attributes?.operation === operation &&
            m.attributes.outcome === outcome,
        )?.state
      assert.deepInclude(
        sample('interrupt', end === 'idle' ? 'success' : 'timeout'),
        { count: 1, sum: 700 },
      )
      assert.deepInclude(
        sample('turn', end === 'idle' ? 'interrupted' : 'forced'),
        { count: 1, sum: 700 },
      )
      assert.deepInclude(
        sample('turn', end === 'idle' ? 'success' : 'incomplete'),
        end === 'idle' ? { count: 1, sum: 300 } : { count: 2, sum: 1500 },
      )
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
)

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
