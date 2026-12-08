// The end of a run (see Runs, as far as the engine needs them in the spec of
// #5). The runner API of #7 calls it, and the tests call it directly.

import { Effect } from 'effect'
import { Database } from '../store/database.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { NotFoundError } from '../store/not-found.ts'
import { withTask } from '../store/with-task.ts'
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
 * Records the end of a run under the lock of its task: the run keeps its
 * state, its result or its reason and its active time, the task adds the
 * active time, `run.ended` holds the result as it is, and the walk takes the
 * task on. The end of a run that has ended changes nothing.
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
        const { tx, task, save, append } = context
        const [run] = yield* tx.query('select state from runs where id = $1', [
          end.run,
        ])
        if (!live.has(String(run?.state))) return
        const { outcome } = end
        const result = outcome.state === 'succeeded' ? outcome.result : null
        const reason = outcome.state === 'failed' ? outcome.reason : null
        yield* tx.query(
          `update runs set state = $2, result = $3, reason = $4,
                  active_ms = active_ms + $5, over = true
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
          },
          actor: engine,
          run: end.run,
          ...(end.attempt === undefined ? {} : { attempt: end.attempt }),
        })
        yield* walk(context)
      }),
    )
  })
