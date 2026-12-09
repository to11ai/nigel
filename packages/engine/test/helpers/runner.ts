import { DateTime, Duration, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { type AttemptEnd, endAttempt } from '../../src/runs/end.ts'
import { checkLeases } from '../../src/runs/leases.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'

/** A runner that has every provider of the fixtures. */
export const runner = {
  runner: 'runner-1',
  providers: ['docker'],
  harnesses: { 'claude-code': ['1.0.0'] },
} satisfies Claim

/** Claims as `runner`, or as the runner that `more` makes of it. */
export const claim = (more: Partial<Claim> = {}) =>
  claimRun({ ...runner, ...more })

/** Claims as `runner` and fails the test when it finds no run. */
export const claimed = Effect.flatMap(claim(), (reply) =>
  reply === undefined
    ? Effect.die(new Error('the claim found no run'))
    : Effect.succeed(reply),
)

/** Reports the end of an attempt with an active time of 1 s. */
export const report = (
  of: { readonly run: string; readonly attempt: number },
  outcome: AttemptEnd['outcome'],
  activeMs = 1000,
) => endAttempt({ run: of.run, attempt: of.attempt, activeMs, outcome })

// The calls of the tests, each with an id of its own.
let calls = 0

/**
 * Hands in a result with `submit_result` for the attempt, with the id of
 * the call, or a new one.
 */
export const submit = (
  of: { readonly run: string; readonly attempt: number },
  result: unknown,
  id = `call-${++calls}`,
) =>
  callTool({
    run: of.run,
    attempt: of.attempt,
    id,
    tool: 'submit_result',
    arguments: { result },
  })

/**
 * Moves the test clock by `duration` in steps of the interval of the check
 * of the leases, and runs the check after each step. It stands for a
 * control loop that has been checking all along: when no check was made
 * before, it records one at the time now, so that its first check is not
 * late.
 */
export const passing = (duration: Duration.Input) =>
  Effect.gen(function* () {
    yield* (yield* Database).query(
      `update lease_check set checked_at = $1 where checked_at is null`,
      [DateTime.toDate(yield* DateTime.now)],
    )
    const step = defaults.lease.checkMs
    for (let passed = 0; passed < Duration.toMillis(duration); passed += step) {
      yield* TestClock.adjust(Duration.millis(step))
      yield* checkLeases()
    }
  })
