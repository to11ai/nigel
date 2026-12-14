import { readFileSync } from 'node:fs'
import { assert, it } from '@effect/vitest'
import {
  decodeScenario,
  minimize,
  predict,
  replay,
  type Step,
} from '../helpers/attempt-history.ts'

// Numbers advance the clock in milliseconds. Checks stay at most two
// intervals apart, so only the initial check (before any claim) is late.
const until = (elapsed: number): Step[] => {
  const steps: Step[] = []
  while (elapsed > 10_000) {
    steps.push(10_000, 'check')
    elapsed -= 10_000
  }
  return [...steps, elapsed]
}

// Small counterexample when a write is attributed to the newest attempt
// instead of checking the attempt that sent it.
it.effect('retry cannot restore write authority to the first attempt', () =>
  replay([
    'check',
    'claim',
    ...until(60_000),
    'check',
    'verify stop',
    'claim',
    ['write', 1],
  ]),
)

it.effect('reduces the failing history to the saved obsolete write', () => {
  const scenario = decodeScenario(
    JSON.parse(
      readFileSync(new URL('./obsolete-write.json', import.meta.url), 'utf8'),
    ),
  )
  const steps: Step[] = [
    'check',
    'claim',
    ['heartbeat', 1],
    ['write', 1],
    ...until(60_000),
    'check',
    'claim',
    'verify stop',
    'claim',
    ['write', 2],
    ['write', 1],
  ]
  assert.deepStrictEqual(minimize(steps), scenario.operations)
  return replay(steps, scenario.fault)
})

for (const at of [59_999, 60_000, 60_001]) {
  for (const first of ['heartbeat', 'check'] as const) {
    it.effect(
      `${first} first at ${at} ms, then both attempts are abandoned`,
      () => {
        // Keep the last routine check before all three race times.
        const before: Step[] = [
          'check',
          'claim',
          ...until(55_000),
          'check',
          at - 55_000,
          ['write', 1],
        ]
        assert.strictEqual(
          predict(before).at(-1)?.deadline,
          60_000,
          JSON.stringify(before),
        )
        const race: Step[] =
          first === 'heartbeat'
            ? [['heartbeat', 1], 'check']
            : ['check', ['heartbeat', 1]]
        return replay([
          ...before,
          ...race,
          ['write', 1],
          'claim',
          ...until(60_000),
          'check',
          ['write', 1],
          'claim',
          'verify stop',
          'claim',
          ['write', 1],
          ['write', 2],
          5000,
          ['heartbeat', 2],
          5000,
          'check',
          ['heartbeat', 1],
          ...until(55_000),
          'check',
          ['write', 2],
          'verify stop',
          'claim',
        ])
      },
    )
  }
}
