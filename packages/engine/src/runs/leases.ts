// Only the engine ends an attempt for time: the check of the leases ends
// each attempt whose deadline has passed (see Leases in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect } from 'effect'
import { recordEnd } from '../engine/end-run.ts'
import { engine } from '../engine/enter.ts'
import { graphOf } from '../engine/graph.ts'
import { readState } from '../engine/state.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { Usage } from '../store/event-types.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { lockRun } from './fence.ts'

/**
 * Checks the leases once. It reads, without a lock, the held running runs
 * whose deadline has passed, and handles each in a change of its own to its
 * task. Why only running: an attempt that a change ended keeps its holder
 * until it is known to be over, and this check does not end it.
 * It calls nothing by itself: the control loop calls it.
 */
export const checkLeases = Effect.gen(function* () {
  const database = yield* Database
  const clock = yield* TransactionClock
  const passed = yield* database.transaction((tx) =>
    Effect.gen(function* () {
      const at = yield* clock.time(tx)
      return yield* tx.query(
        `select id, task, attempt from runs
          where holder is not null and state = 'running' and deadline <= $1
          order by task, id`,
        [DateTime.toDate(at)],
      )
    }),
  )
  for (const row of passed) {
    yield* withTask(String(row.task), (context) =>
      expireLease(context, String(row.id), Number(row.attempt)),
    )
  }
})

// Ends the live attempt of the run when its deadline has still passed. An
// agent run that kept a valid result succeeds with it. Any other agent run
// and a repeatable action count a lost attempt and are queued
// again, up to the last lost attempt, after which they fail with
// `runner_lost`. Any other action fails with `outcome_unknown`. A run that
// ends for good ends in the same change, and the walk takes the task on.
const expireLease = Effect.fnUntraced(function* (
  context: TaskContext,
  id: string,
  attempt: number,
) {
  const { tx, task, at, save, append } = context
  const run = yield* lockRun(tx, task.id, id)
  if (run === undefined) return
  const repeatable =
    run.kind === 'agent' || (yield* declaresRepeatable(context, run.stage))
  // An agent run that kept a valid result succeeds with it, and no lost
  // attempt is counted.
  const kept = run.kind === 'agent' && run.result !== null
  // Why one statement that checks again: a heartbeat that came first moved
  // the deadline, and the run is then left alone.
  const [ended] = yield* tx.query(
    `update runs set holder = null, deadline = null,
            lost_attempts = lost_attempts + case when $6 then 0 else 1 end,
            active_ms = active_ms + reported_ms,
            state = case when $6 then 'succeeded'
                         when $4 and lost_attempts + 1 < $5 then 'queued'
                         else 'failed' end
      where id = $1 and attempt = $2 and state = 'running'
        and deadline <= $3
      returning state, reported_ms, usage`,
    [
      id,
      attempt,
      DateTime.toDate(at),
      repeatable,
      defaults.lease.lostAttempts,
      kept,
    ],
  )
  if (ended === undefined) return
  const activeMs = Number(ended.reported_ms)
  const outcome = ended.state as 'queued' | 'failed' | 'succeeded'
  yield* save({ activeMs: (yield* readState(tx, task.id)).activeMs + activeMs })
  yield* append({
    type: 'run.lease_expired',
    payload: {
      runner: String(run.holder),
      reason: 'deadline',
      outcome,
      active_ms: activeMs,
      usage: ended.usage as Usage,
    },
    actor: engine,
    run: id,
    attempt,
  })
  if (outcome === 'queued') return
  yield* recordEnd(context, {
    run: id,
    attempt,
    outcome:
      outcome === 'succeeded'
        ? { state: 'succeeded', result: run.result }
        : {
            state: 'failed',
            reason: repeatable ? 'runner_lost' : 'outcome_unknown',
          },
    activeMs: 0,
    actor: engine,
    afterEnd: true,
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
