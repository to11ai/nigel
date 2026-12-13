// The end of a run. The runner API records the end of an attempt through
// `recordEnd`, behind the fence.

import { Effect } from 'effect'
import type { ReportedFiles } from '../runs/end.ts'
import type { Actor } from '../store/event.ts'
import type { PayloadOf, Usage } from '../store/event-types.ts'
import { loadDefinition } from '../store/snapshots.ts'
import type { TaskContext } from '../store/with-task.ts'
import { skipRunQuestions } from './end-questions.ts'
import { engine } from './enter.ts'
import { readState, timeLeft } from './state.ts'
import { walk } from './walk.ts'

/** How a run ended: with a result, or failed with its reason. */
export type RunOutcome =
  | { readonly state: 'succeeded'; readonly result: unknown }
  | { readonly state: 'failed'; readonly reason: string }

export interface RunEnd {
  readonly run: string
  /** The attempt that ended; nothing for a run that never started. */
  readonly attempt?: number | undefined
  readonly outcome: RunOutcome
  readonly files?: ReportedFiles
}

/**
 * Records the end of a run in the change of its task: the open questions
 * of the run are skipped, with the reason `run_ended` for a run that failed
 * and `result` for one that succeeded, the run keeps its
 * state, its result or its reason and its active time, has no holder and is
 * over, the task adds the active time, `run.ended` holds the result as it is
 * with the usage of the attempt, and the walk takes the task on. The trust
 * level of `run.ended` follows the writer of the result: `agent` for an agent
 * run, `external` for an action. With `afterEnd`, an event before it ended
 * the attempt and counted its active time and its usage, in the change or,
 * for a paused run that is queued again, in an earlier one: the caller
 * gives 0 ms, and `run.ended` holds no usage. With `held`, the
 * change ended an attempt that its runner still holds: the run keeps its
 * holder and is not yet over, and `run.ended` counts the active time that
 * the last heartbeat reported and holds the usage of the attempt, as for a
 * move. With `atTaskLimit`, the run stopped at the time limit of its task,
 * and it keeps that its limit was the one of the task.
 */
export const recordEnd = Effect.fnUntraced(function* (
  context: TaskContext,
  end: RunEnd & {
    readonly actor: Actor
    readonly atTaskLimit?: boolean
  } & (
      | {
          /** The active time of the attempt in milliseconds. */
          readonly activeMs: number
          readonly afterEnd?: boolean
          readonly held?: false
        }
      | { readonly held: true }
    ),
) {
  const held = end.held === true
  if (held) context.endExecution()
  const { tx, task, save, append } = context
  const [run] = yield* tx.query(
    'select kind, usage, reported_ms from runs where id = $1',
    [end.run],
  )
  const spent = end.held === true ? Number(run?.reported_ms) : end.activeMs
  const { outcome } = end
  // Why also a run that succeeds: a run that kept its result while it
  // still waited ends with it, and a result wins over a question.
  yield* skipRunQuestions(
    context,
    end.run,
    outcome.state === 'failed' ? 'run_ended' : 'result',
  )
  const result = outcome.state === 'succeeded' ? outcome.result : null
  const reason = outcome.state === 'failed' ? outcome.reason : null
  yield* tx.query(
    `update runs set state = $2, result = $3, reason = $4,
            active_ms = active_ms + $5, over = not $6,
            holder = case when $6 then holder end,
            time_limit_of = case when $7 then 'task' else time_limit_of end
      where id = $1`,
    [
      end.run,
      outcome.state,
      result === null ? null : JSON.stringify(result),
      reason,
      spent,
      held,
      end.atTaskLimit === true,
    ],
  )
  const { activeMs } = yield* readState(tx, task.id)
  yield* save({ activeMs: activeMs + spent })
  yield* append({
    type: 'run.ended',
    payload: {
      state: outcome.state,
      ...(outcome.state === 'succeeded'
        ? { result: outcome.result as PayloadOf<'run.ended'>['result'] }
        : { reason: outcome.reason }),
      active_ms: spent,
      ...((end.held !== true && end.afterEnd === true) ||
      run?.usage === null ||
      run?.usage === undefined
        ? {}
        : { usage: run.usage as Usage }),
    },
    actor: end.actor,
    trust: run?.kind === 'agent' ? 'agent' : 'external',
    run: end.run,
    ...(end.attempt === undefined ? {} : { attempt: end.attempt }),
  })
  // Why only in this change: the path and digest belong to the artifact,
  // and a second copy in the result would survive a removal.
  yield* walk(context, { files: end.files })
})

/**
 * Whether the task has no time left after `moreMs` more, as the walk checks
 * it before it queues a run. A change that queues a run again without the
 * walk asks it first: when it is used up, it ends the run with
 * `endAtTaskLimit` instead. Why: the next claim would otherwise give the run
 * a time limit of nothing.
 */
export const taskTimeUsedUp = Effect.fnUntraced(function* (
  context: TaskContext,
  moreMs = 0,
) {
  const { tx, task } = context
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const left = timeLeft(
    yield* readState(tx, task.id),
    snapshot.definition.project,
    moreMs,
  )
  return left !== undefined && left <= 0
})

/**
 * Ends a run that would be queued again and whose task has no time left, as
 * a stop at the limit of the task: it fails with `budget_time` and the
 * engine as its actor, keeps that its limit was the one of the task, and the
 * walk makes the task need a decision with `budget_time`. With `afterEnd`,
 * the event before it ended the attempt and counted its time, and the
 * caller gives 0 ms.
 */
export const endAtTaskLimit = (
  context: TaskContext,
  end: Pick<RunEnd, 'run' | 'attempt'> & {
    /** The active time of the attempt in milliseconds. */
    readonly activeMs: number
    readonly afterEnd?: boolean
  },
) =>
  recordEnd(context, {
    ...end,
    outcome: { state: 'failed', reason: 'budget_time' },
    actor: engine,
    atTaskLimit: true,
  })
