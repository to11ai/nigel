import { Duration, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { type AttemptEnd, endAttempt } from '../../src/runs/end.ts'
import { checkLeases } from '../../src/runs/leases.ts'
import type { Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { byHand } from './fold.ts'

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

/** A steering message for a run that a test writes by hand. */
export interface HandWrittenSteering {
  readonly task: string
  readonly run: string
  readonly number: number
  readonly kind: 'answers' | 'comment' | 'redirect'
  readonly text: string
  /** The cursors of the events whose text the message holds. */
  readonly events?: ReadonlyArray<string>
}

/**
 * Inserts a steering message that is not handed yet, as the writers of the
 * messages do, and says so to the fold.
 */
export const steer = (owner: Statements, message: HandWrittenSteering) =>
  Effect.gen(function* () {
    const { task, run, number, kind, text, events = [] } = message
    yield* owner.query(
      `insert into steering (task, run, number, kind, text, events)
       select $1, $2, $3, $4, $5,
              coalesce(array_agg(position order by position), '{}')
         from events where task = $1 and cursor = any($6)`,
      [task, run, number, kind, text, events],
    )
    yield* byHand(owner, task, 'a steering message is written by hand')
  })

/**
 * Moves the test clock by `duration` in steps of the interval of the check
 * of the leases, and runs the check after each step.
 */
export const passing = (duration: Duration.Input) =>
  Effect.gen(function* () {
    const step = defaults.lease.checkMs
    for (let passed = 0; passed < Duration.toMillis(duration); passed += step) {
      yield* TestClock.adjust(Duration.millis(step))
      yield* checkLeases
    }
  })
