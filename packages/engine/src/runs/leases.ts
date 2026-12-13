// Only the engine ends an attempt for time: the check of the leases ends
// each attempt whose deadline has passed, after a late check has given it a
// grace, and the attempts of a runner that is gone end at once (see Leases
// in docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect, Schema } from 'effect'
import { endAtTaskLimit, recordEnd, taskTimeUsedUp } from '../engine/end-run.ts'
import { engine } from '../engine/enter.ts'
import { graphOf } from '../engine/graph.ts'
import { readState } from '../engine/state.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { Usage } from '../store/event-types.ts'
import { Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { Admission } from './admission.ts'
import { recordOver } from './confirm.ts'
import { retainExecution } from './executions.ts'
import { liveAttempt, lockRun } from './fence.ts'
import { runnerInput } from './input.ts'
import { recordPause, stillWaits } from './pause.ts'

// How a lease ends: at its deadline, which a late check can move first, or
// at once, because its runner is gone.
type Ending =
  | { readonly reason: 'deadline'; readonly late: boolean }
  | { readonly reason: 'runner_gone'; readonly runner: string }

export interface LeaseCheck {
  /** Whether the control plane has just started. */
  readonly started?: boolean
}

/**
 * Checks the leases once. It reads the time now and the time of the last
 * check. The check is late when the control plane has just started, when no
 * check was made before, or when more than `lease.lateAfterChecks`
 * intervals have passed since the last one. It reads, without a lock, the
 * held runs whose deadline has passed, and on a late check every held
 * running or waiting run, and handles each in a change of its own to its
 * task. An attempt that a change ended is left to its runner until its
 * deadline, also on a late check, and is then over. At its end it keeps the time that it
 * read as the time of the last check.
 * It calls nothing by itself: the control loop calls it.
 */
export const checkLeases = (check: LeaseCheck = {}) =>
  Effect.gen(function* () {
    const database = yield* Database
    const clock = yield* TransactionClock
    const { at, late, held } = yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const at = yield* clock.time(tx)
        const [row] = yield* tx.query('select checked_at from lease_check')
        const last = row?.checked_at as Date | null | undefined
        const { checkMs, lateAfterChecks } = defaults.lease
        const late =
          check.started === true ||
          last === null ||
          last === undefined ||
          DateTime.toEpochMillis(at) - last.getTime() >
            lateAfterChecks * checkMs
        const held = yield* tx.query(
          `select id, task, attempt from runs
            where holder is not null
              and (deadline <= $1
                   or ($2::boolean and state in ('running', 'waiting')))
            order by task, id`,
          [DateTime.toDate(at), late],
        )
        return { at, late, held }
      }),
    )
    yield* endEach(held, { reason: 'deadline', late })
    // Why in a transaction of its own after the changes: no change to a
    // task reads or locks the row, and a crash before it leaves the next
    // check late.
    yield* database.transaction((tx) =>
      tx.query('update lease_check set checked_at = $1', [DateTime.toDate(at)]),
    )
  })

/**
 * Ends at once every live attempt that the runner holds, without its
 * deadline and without a grace, with the outcomes of a lost attempt, and
 * makes every attempt of it that a change ended over. It calls nothing by
 * itself: each start of the control plane calls it for the runner of the
 * process before. A text with a zero character is the id of no runner, so
 * nothing ends.
 */
export const runnerGone = runnerInput(
  Schema.Struct({ runner: Text }),
  (runner: string) => ({ runner }),
  ({ runner }) =>
    Effect.gen(function* () {
      const held = yield* (yield* Database).query(
        `select id, task, attempt from runs
          where holder = $1
          order by task, id`,
        [runner],
      )
      yield* endEach(held, { reason: 'runner_gone', runner })
    }),
  () => Effect.void,
)

// Handles each run that the check or the end of a runner that is gone read,
// in a change of its own to its task.
const endEach = Effect.fnUntraced(function* (
  runs: ReadonlyArray<Record<string, unknown>>,
  ending: Ending,
) {
  const admission = yield* Admission
  yield* Effect.forEach(
    runs,
    (row) =>
      withTask(String(row.task), (context) =>
        endLease(
          context,
          String(row.id),
          Number(row.attempt),
          ending,
          admission,
        ),
      ),
    { discard: true },
  )
})

// An attempt that a change ended is over when its deadline has still
// passed, or when its runner is gone, and no active time is added. On a
// late check, a live attempt with fewer graces than the default gets one:
// its deadline moves to one lease from now, whether it has passed or not,
// and the run is left alone. Otherwise the live attempt ends when its
// deadline has still passed, or when its runner is gone. An attempt that
// still waits for answers is paused. Otherwise an agent run that kept
// a valid result succeeds with it. Any other agent run and a
// repeatable action count a lost attempt and are queued again, up to the
// last lost attempt, after which they fail with `runner_lost`. Any other
// action fails with `outcome_unknown`. A run that would be queued again
// fails with `budget_time` when its task has no time left. A run that ends
// for good ends in the same change, and the walk takes the task on.
const endLease = Effect.fnUntraced(function* (
  context: TaskContext,
  id: string,
  attempt: number,
  ending: Ending,
  admission: Admission['Service'],
) {
  const { tx, task, at, save, append } = context
  const lose = () => {
    admission.close(id, attempt)
    return retainExecution(tx, id, attempt, 'both')
  }
  const run = yield* lockRun(tx, task.id, id)
  if (run === undefined) return
  // Why a check again under the lock: a heartbeat that came first moved the
  // deadline, and a claim that came first changed the holder or the attempt.
  const [condition, bound] =
    ending.reason === 'deadline'
      ? ['deadline <= $3', DateTime.toDate(at)]
      : ['holder = $3', ending.runner]
  if (!liveAttempt.has(run.state)) {
    const [due] = yield* tx.query(
      `select 1 from runs
        where id = $1 and attempt = $2 and holder is not null and ${condition}`,
      [id, attempt, bound],
    )
    if (due === undefined) return
    yield* lose()
    yield* recordOver(context, {
      run: id,
      attempt,
      way: ending.reason,
      activeMs: 0,
      actor: engine,
    })
    return
  }
  if (ending.reason === 'deadline' && ending.late) {
    const [graced] = yield* tx.query(
      `update runs set deadline = $3, graces = graces + 1
        where id = $1 and attempt = $2 and state in ('running', 'waiting')
          and graces < $4
        returning id`,
      [
        id,
        attempt,
        DateTime.toDate(
          DateTime.add(at, { milliseconds: defaults.lease.leaseMs }),
        ),
        defaults.lease.graces,
      ],
    )
    if (graced !== undefined) return
  }
  // An attempt that still waits for answers is paused, and no lost attempt
  // is counted.
  if (yield* stillWaits(context, run)) {
    const [due] = yield* tx.query(
      `select reported_ms from runs
        where id = $1 and attempt = $2 and ${condition}`,
      [id, attempt, bound],
    )
    if (due === undefined) return
    yield* lose()
    return yield* recordPause(context, {
      run: id,
      attempt,
      runner: String(run.holder),
      activeMs: Number(due.reported_ms),
      ending: { type: 'run.lease_expired', reason: ending.reason },
    })
  }
  const repeatable =
    run.kind === 'agent' || (yield* declaresRepeatable(context, run.stage))
  // An agent run that kept a valid result succeeds with it, and no lost
  // attempt is counted.
  const kept = run.kind === 'agent' && run.result !== null
  const [ended] = yield* tx.query(
    `update runs set holder = null, deadline = null,
            lost_attempts = lost_attempts + case when $6 then 0 else 1 end,
            active_ms = active_ms + reported_ms,
            state = case when $6 then 'succeeded'
                         when $4 and lost_attempts + 1 < $5 then 'queued'
                         else 'failed' end
      where id = $1 and attempt = $2 and state in ('running', 'waiting')
        and ${condition}
      returning state, reported_ms, usage`,
    [id, attempt, bound, repeatable, defaults.lease.lostAttempts, kept],
  )
  if (ended === undefined) return
  yield* lose()
  const activeMs = Number(ended.reported_ms)
  yield* save({ activeMs: (yield* readState(tx, task.id)).activeMs + activeMs })
  // A run that would be queued again fails when its task has no time left.
  const atTaskLimit =
    ended.state === 'queued' && (yield* taskTimeUsedUp(context))
  const outcome = atTaskLimit
    ? 'failed'
    : (ended.state as 'queued' | 'failed' | 'succeeded')
  yield* append({
    type: 'run.lease_expired',
    payload: {
      runner: String(run.holder),
      reason: ending.reason,
      outcome,
      active_ms: activeMs,
      usage: ended.usage as Usage,
    },
    actor: engine,
    run: id,
    attempt,
  })
  if (outcome === 'queued') return
  const end = { run: id, attempt, activeMs: 0, afterEnd: true }
  if (atTaskLimit) return yield* endAtTaskLimit(context, end)
  yield* recordEnd(context, {
    ...end,
    outcome:
      outcome === 'succeeded'
        ? { state: 'succeeded', result: run.result }
        : {
            state: 'failed',
            reason: repeatable ? 'runner_lost' : 'outcome_unknown',
          },
    actor: engine,
  })
})

// Whether the action stage declares `repeatable: true`. Only the
// declaration counts.
const declaresRepeatable = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: string,
) {
  const { tx, task } = context
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const declared: Readonly<Record<string, unknown>> | undefined =
    graphOf(snapshot).stage(stage)?.stage
  return declared?.repeatable === true
})
