// The end of a run. The runner API records the end of an attempt through
// `recordEnd`, behind the fence.

import { Effect } from 'effect'
import type { Actor } from '../store/event.ts'
import type { PayloadOf, Usage } from '../store/event-types.ts'
import type { TaskContext } from '../store/with-task.ts'
import { readState } from './state.ts'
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
}

/**
 * Records the end of a run in the change of its task: the run keeps its
 * state, its result or its reason and its active time, has no holder and is
 * over, the task adds the active time, `run.ended` holds the result as it is
 * with the usage of the attempt, and the walk takes the task on. The trust
 * level of `run.ended` follows the writer of the result: `agent` for an agent
 * run, `external` for an action. With `afterEnd`, an event before it in
 * the change ended the attempt and counted its active time and its usage:
 * the caller gives 0 ms, and `run.ended` holds no usage. With `held`, the
 * change ended an attempt that its runner still holds: the run keeps its
 * holder and is not yet over, and `run.ended` counts the active time that
 * the last heartbeat reported and holds the usage of the attempt, as for a
 * move.
 */
export const recordEnd = Effect.fnUntraced(function* (
  context: TaskContext,
  end: RunEnd & { readonly actor: Actor } & (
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
  const { tx, task, save, append } = context
  const [run] = yield* tx.query(
    'select kind, usage, reported_ms from runs where id = $1',
    [end.run],
  )
  const spent = end.held === true ? Number(run?.reported_ms) : end.activeMs
  const { outcome } = end
  const result = outcome.state === 'succeeded' ? outcome.result : null
  const reason = outcome.state === 'failed' ? outcome.reason : null
  yield* tx.query(
    `update runs set state = $2, result = $3, reason = $4,
            active_ms = active_ms + $5, over = not $6,
            holder = case when $6 then holder end
      where id = $1`,
    [
      end.run,
      outcome.state,
      result === null ? null : JSON.stringify(result),
      reason,
      spent,
      held,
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
  yield* walk(context)
})
