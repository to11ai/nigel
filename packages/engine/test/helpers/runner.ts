import { Effect } from 'effect'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { type AttemptEnd, endAttempt } from '../../src/runs/end.ts'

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
