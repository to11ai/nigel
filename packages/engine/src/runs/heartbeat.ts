// A runner renews the leases of all its attempts with one heartbeat (see
// Heartbeat and steering messages in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect } from 'effect'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { NotFoundError } from '../store/not-found.ts'
import { withTask } from '../store/with-task.ts'
import { type AttemptRefusedError, RunnerInputError } from './errors.ts'
import { checkAttempt } from './fence.ts'

/** An attempt that a heartbeat names. */
export interface AttemptBeat {
  readonly run: string
  readonly attempt: number
  /** The active time of the attempt so far, in milliseconds. */
  readonly activeMs: number
}

export interface Heartbeat {
  /** Each attempt that the runner holds. */
  readonly attempts: ReadonlyArray<AttemptBeat>
}

/**
 * What a heartbeat answers for an attempt: alive, or not alive with the
 * reason that the fence gives.
 */
export type Liveness =
  | { readonly run: string; readonly attempt: number; readonly alive: true }
  | {
      readonly run: string
      readonly attempt: number
      readonly alive: false
      readonly why: AttemptRefusedError['why']
    }

/**
 * Renews the lease of each attempt that is alive: its deadline becomes the
 * time of the change plus one lease, its graces are 0, and the run keeps
 * the largest active time that the runner reported for the attempt. It
 * handles the attempts of one task in one change to that task, one task
 * after another, and it appends no event and saves no task. It answers for
 * each attempt in the order of the heartbeat. An active time that does not
 * fit, a run that is not there and an attempt that never started fail the
 * whole heartbeat before it renews anything.
 */
export const heartbeat = (beat: Heartbeat) =>
  Effect.gen(function* () {
    for (const { activeMs } of beat.attempts) {
      if (!Number.isSafeInteger(activeMs) || activeMs < 0) {
        return yield* new RunnerInputError({
          input: 'active_ms',
          message:
            'the active time is a whole number of milliseconds, 0 or more',
        })
      }
    }
    const rows = yield* (yield* Database).query(
      'select id, task, attempt from runs where id = any($1)',
      [beat.attempts.map(({ run }) => run)],
    )
    const runs = new Map(rows.map((row) => [String(row.id), row]))
    // The attempts of each task. Why read before any change: an attempt
    // that has started stays started, so the fence under the lock can only
    // refuse it, and a heartbeat that names no run renews nothing.
    const byTask = new Map<string, Array<AttemptBeat>>()
    for (const named of beat.attempts) {
      const row = runs.get(named.run)
      if (row === undefined) {
        return yield* new NotFoundError({
          what: 'run',
          id: named.run,
          message: `no run has the id ${named.run}`,
        })
      }
      if (row.attempt === null || named.attempt > Number(row.attempt)) {
        return yield* new NotFoundError({
          what: 'attempt',
          id: `${named.run}/${named.attempt}`,
          message: `the run ${named.run} has no attempt ${named.attempt}`,
        })
      }
      const task = String(row.task)
      byTask.set(task, [...(byTask.get(task) ?? []), named])
    }
    const answers = new Map<AttemptBeat, Liveness>()
    for (const [task, named] of byTask) {
      yield* withTask(task, (context) =>
        Effect.gen(function* () {
          const deadline = DateTime.toDate(
            DateTime.add(context.at, { milliseconds: defaults.lease.leaseMs }),
          )
          for (const one of named) {
            const { run, attempt } = one
            const refused = yield* checkAttempt(context, run, attempt).pipe(
              Effect.as(undefined),
              Effect.catchTag('AttemptRefusedError', (error) =>
                Effect.succeed(error),
              ),
            )
            if (refused !== undefined) {
              answers.set(one, { run, attempt, alive: false, why: refused.why })
              continue
            }
            // Why the largest: the active time of an attempt only grows, and
            // an older heartbeat can arrive after a newer one.
            yield* context.tx.query(
              `update runs set deadline = $2, graces = 0,
                      reported_ms = greatest(reported_ms, $3)
                where id = $1`,
              [run, deadline, one.activeMs],
            )
            answers.set(one, { run, attempt, alive: true })
          }
        }),
      )
    }
    return beat.attempts.map((one) => answers.get(one) as Liveness)
  })
