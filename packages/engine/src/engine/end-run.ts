// The end of a run. The runner API records the end of an attempt through
// `recordEnd`, behind the fence, and the tests call `endRun` directly.

import { Effect } from 'effect'
import { Database } from '../store/database.ts'
import type { Actor } from '../store/event.ts'
import type { PayloadOf, Usage } from '../store/event-types.ts'
import { NotFoundError } from '../store/not-found.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { engine } from './enter.ts'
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
  /** The active time of the attempt in milliseconds. */
  readonly activeMs: number
}

// The states of a run that has not ended.
const live = new Set(['queued', 'running', 'waiting', 'paused'])

/**
 * Records the end of a run in the change of its task: the run keeps its
 * state, its result or its reason and its active time, has no holder and is
 * over, the task adds the active time, `run.ended` holds the result as it is
 * with the usage of the attempt, and the walk takes the task on. The trust
 * level of `run.ended` follows the writer of the result: `agent` for an agent
 * run, `external` for an action. With `afterEnd`, an event before it in
 * the change ended the attempt and counted its active time and its usage:
 * the caller gives 0 ms, and `run.ended` holds no usage.
 */
export const recordEnd = Effect.fnUntraced(function* (
  context: TaskContext,
  end: RunEnd & { readonly actor: Actor; readonly afterEnd?: boolean },
) {
  const { tx, task, save, append } = context
  const [run] = yield* tx.query('select kind, usage from runs where id = $1', [
    end.run,
  ])
  const { outcome } = end
  const result = outcome.state === 'succeeded' ? outcome.result : null
  const reason = outcome.state === 'failed' ? outcome.reason : null
  yield* tx.query(
    `update runs set state = $2, result = $3, reason = $4,
            active_ms = active_ms + $5, over = true, holder = null
      where id = $1`,
    [
      end.run,
      outcome.state,
      result === null ? null : JSON.stringify(result),
      reason,
      end.activeMs,
    ],
  )
  const { activeMs } = yield* readState(tx, task.id)
  yield* save({ activeMs: activeMs + end.activeMs })
  yield* append({
    type: 'run.ended',
    payload: {
      state: outcome.state,
      ...(outcome.state === 'succeeded'
        ? { result: outcome.result as PayloadOf<'run.ended'>['result'] }
        : { reason: outcome.reason }),
      active_ms: end.activeMs,
      ...(end.afterEnd === true ||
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

/**
 * Records the end of a run under the lock of its task, with the engine as
 * its actor. The end of a run that has ended changes nothing.
 */
export const endRun = (end: RunEnd) =>
  Effect.gen(function* () {
    const [found] = yield* (yield* Database).query(
      'select task from runs where id = $1',
      [end.run],
    )
    if (found === undefined) {
      return yield* new NotFoundError({
        what: 'run',
        id: end.run,
        message: `no run has the id ${end.run}`,
      })
    }
    return yield* withTask(String(found.task), (context) =>
      Effect.gen(function* () {
        const [run] = yield* context.tx.query(
          'select state from runs where id = $1',
          [end.run],
        )
        if (!live.has(String(run?.state))) return
        yield* recordEnd(context, { ...end, actor: engine })
      }),
    )
  })
