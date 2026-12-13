import { DateTime, Duration, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { type AttemptEnd, endAttempt } from '../../src/runs/end.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { checkLeases } from '../../src/runs/leases.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { TestDatabase } from './database.ts'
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

// The calls of the tests, each with an id of its own.
let calls = 0

/**
 * Hands in a result with `submit_result` for the attempt, with the id of
 * the call, or a new one.
 */
export const submit = (
  of: { readonly run: string; readonly attempt: number },
  result: unknown,
  id?: string,
) => call(of, 'submit_result', { result }, id)

/**
 * Calls an engine tool for the attempt, with the id of the call, or a new
 * one.
 */
export const call = (
  of: { readonly run: string; readonly attempt: number },
  tool: string,
  args: unknown,
  id = `call-${++calls}`,
) => callTool({ run: of.run, attempt: of.attempt, id, tool, arguments: args })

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

/** The simulated runner starts no processes. Stand in for verification of
 * termination after lease loss, leaving cleanup outstanding. */
export const verifyStopped = Effect.fnUntraced(function* ({
  run,
  attempt,
}: {
  run: string
  attempt: number
}) {
  const { owner } = yield* TestDatabase
  yield* owner.query(
    `update unresolved_executions set termination_pending = false
    where run = $1 and attempt = $2 and termination_pending and cleanup_pending`,
    [run, attempt],
  )
})

/**
 * Moves the test clock by `duration` in steps of the interval of the check
 * of the leases, and runs the check after each step. It stands for a
 * control loop that has been checking all along: when no check was made
 * before, it records one at the time now, so that its first check is not
 * late. The simulated controller verifies termination after the checks.
 */
export const passing = (duration: Duration.Input) =>
  Effect.gen(function* () {
    const held = (yield* outstandingExecutions).filter(
      (execution) => execution.held,
    )
    yield* (yield* Database).query(
      `update lease_check set checked_at = $1 where checked_at is null`,
      [DateTime.toDate(yield* DateTime.now)],
    )
    const step = defaults.lease.checkMs
    for (let passed = 0; passed < Duration.toMillis(duration); passed += step) {
      yield* TestClock.adjust(Duration.millis(step))
      yield* checkLeases()
    }
    for (const attempt of held) yield* verifyStopped(attempt)
  })
