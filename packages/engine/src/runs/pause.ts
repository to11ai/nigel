// The end of an attempt that waits for answers is a pause: it ends the
// attempt and not the run (see Waiting and continuing in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { Effect, Schema } from 'effect'
import { endAtTaskLimit, taskTimeUsedUp } from '../engine/end-run.ts'
import { engine } from '../engine/enter.ts'
import { readState } from '../engine/state.ts'
import type { Usage } from '../store/event-types.ts'
import type { TaskContext } from '../store/with-task.ts'
import { PauseRefusedError, RunnerInputError } from './errors.ts'
import { AttemptReport, retainExecution } from './executions.ts'
import { type LockedRun, withAttempt } from './fence.ts'
import { runnerInput } from './input.ts'

const AttemptPause = Schema.Struct({
  ...AttemptReport.fields,
  /**
   * Why the runner ends the attempt: its warm period ended, or a claimed
   * run needs its place.
   */
  reason: Schema.Literals(['warm_period', 'place']),
})

export type AttemptPause = typeof AttemptPause.Type

/**
 * Reports the pause of an attempt that still waits, through the fence:
 * `run.paused` with the reason, the active time and the usage of the
 * attempt ends it (`recordPause`). An attempt that does not still wait is
 * a `PauseRefusedError`: it stays alive, and nothing is written.
 */
export const pauseAttempt = runnerInput(AttemptPause, (pause) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(pause.activeMs) || pause.activeMs < 0) {
      return yield* new RunnerInputError({
        input: 'active_ms',
        message: 'the active time is a whole number of milliseconds, 0 or more',
      })
    }
    return yield* withAttempt(pause.run, pause.attempt, (context, run) =>
      Effect.gen(function* () {
        if (!(yield* stillWaits(context, run))) {
          return yield* new PauseRefusedError({
            why: 'not_waiting',
            message: `the attempt ${pause.attempt} of the run ${run.id} does not wait for answers`,
          })
        }
        yield* retainExecution(
          context.tx,
          pause.run,
          pause.attempt,
          pause.pending,
        )
        yield* recordPause(context, {
          run: run.id,
          attempt: pause.attempt,
          runner: String(run.holder),
          activeMs: pause.activeMs,
          ending: { type: 'run.paused', reason: pause.reason },
        })
      }),
    )
  }),
)

/**
 * Whether the live attempt of the run still waits: it keeps no valid result,
 * and its run waits, or runs again while the answers or redirect that
 * ended the wait is not confirmed. Why a result rules it out: a result wins
 * over a question, so a run that kept one ends with it. Why the second
 * case: an answer can cross the end of the warm period, and the attempt did
 * no work since it waited.
 */
export const stillWaits = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
) {
  if (run.result !== null) return false
  if (run.state === 'waiting') return true
  if (run.state !== 'running') return false
  const [unconfirmed] = yield* context.tx.query(
    `select 1 from steering
      where run = $1 and (kind = 'answers' or redirect_ends_wait) and delivered_at is null
      limit 1`,
    [run.id],
  )
  return unconfirmed !== undefined
})

/**
 * The condition of SQL on an event `e` that ended an attempt in a pause.
 * Why one text: the window of a run that could not run and the prompt both
 * look for the last pause. A removed payload is a mark that names its
 * payload.removed, which keeps the outcome among the structure. A removed
 * payload.removed is a mark in its turn, so the structure lies one `kept`
 * deeper for each removal on the way.
 */
export const endedInPause = `(e.type = 'run.paused'
  or (e.type = 'run.lease_expired'
      and case when not e.removed then e.payload ->> 'outcome'
               else (with recursive chain (depth, cursor) as (
                       select 1, e.payload -> 'removed' ->> 'cursor'
                       union all
                       select chain.depth + 1, m.payload -> 'removed' ->> 'cursor'
                         from chain
                         join events m on m.task = e.task and m.cursor = chain.cursor
                        where m.type = 'payload.removed' and m.removed)
                     select m.payload #> array_fill('kept'::text, array[chain.depth])
                              ->> 'outcome'
                       from chain
                       join events m on m.task = e.task and m.cursor = chain.cursor
                      where m.type = 'payload.removed' and not m.removed)
           end = 'paused'))`

/** How an attempt that still waits ended. */
export type PauseEnding =
  | {
      readonly type: 'run.paused'
      readonly reason: 'warm_period' | 'place' | 'released'
    }
  | {
      readonly type: 'run.lease_expired'
      readonly reason: 'deadline' | 'runner_gone'
    }

/**
 * Pauses a run whose live attempt still waits, in the change of its task:
 * the run has no holder and no deadline, adds the active time, and its lost
 * attempts, its give-backs and its time for a next try are set back. Why:
 * they bound a run that fails again and again by itself, and between two
 * pauses stands the answer of a person. The run is `paused` while a
 * question of it is open, and `queued` at once otherwise. The task adds the
 * active time, and the event of the ending carries it with the usage of the
 * attempt and ends the attempt. A run that is queued again while its task
 * has no time left fails with `budget_time`. The caller has checked that
 * the attempt still waits.
 */
export const recordPause = Effect.fnUntraced(function* (
  context: TaskContext,
  pause: {
    readonly run: string
    readonly attempt: number
    readonly runner: string
    readonly activeMs: number
    readonly ending: PauseEnding
  },
) {
  const { tx, task, save, append } = context
  const [paused] = yield* tx.query(
    `update runs set holder = null, deadline = null, next_try = null,
            lost_attempts = 0, give_backs = 0, active_ms = active_ms + $3,
            state = case when exists (
                           select 1 from questions
                            where task = $2 and run = $1 and state = 'open')
                         then 'paused' else 'queued' end
      where id = $1
      returning state, usage`,
    [pause.run, task.id, pause.activeMs],
  )
  const { activeMs } = yield* readState(tx, task.id)
  yield* save({ activeMs: activeMs + pause.activeMs })
  const usage = paused?.usage as Usage
  const { ending } = pause
  yield* append(
    ending.type === 'run.paused'
      ? {
          type: 'run.paused',
          payload: {
            runner: pause.runner,
            reason: ending.reason,
            active_ms: pause.activeMs,
            usage,
          },
          actor: { kind: 'runner', id: pause.runner },
          run: pause.run,
          attempt: pause.attempt,
        }
      : {
          type: 'run.lease_expired',
          payload: {
            runner: pause.runner,
            reason: ending.reason,
            outcome: 'paused',
            active_ms: pause.activeMs,
            usage,
          },
          actor: engine,
          run: pause.run,
          attempt: pause.attempt,
        },
  )
  if (paused?.state === 'queued' && (yield* taskTimeUsedUp(context))) {
    yield* endAtTaskLimit(context, {
      run: pause.run,
      attempt: pause.attempt,
      activeMs: 0,
      afterEnd: true,
    })
    return { queued: false }
  }
  return { queued: paused?.state === 'queued' }
})
