// The actions in the background (see Tasks and the thread in
// docs/design/tasks-and-process.md). An action is a row that names its task,
// its kind and a key. A worker claims a row by deleting it under the lock of
// its task, so the lock of the task comes first, and a second run of the
// same row finds it gone and does nothing.

import { Effect } from 'effect'
import { Database } from '../store/database.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { needDecision } from './decision.ts'
import { engine } from './enter.ts'
import { needsOf } from './needs.ts'
import { walk } from './walk.ts'

/** An action in the background, as its row names it. */
export interface BackgroundAction {
  readonly task: string
  readonly kind: 'unblock'
  /** For `unblock`, the id of the needed task that ended. */
  readonly key: string
}

/**
 * Runs one action in one change to its task, under the lock of that task
 * alone. It deletes the row and, when the row was there, does the action.
 * It gives whether the row was there. A row that runs twice appends nothing
 * the second time.
 */
export const runAction = (action: BackgroundAction) =>
  withTask(action.task, (context) =>
    Effect.gen(function* () {
      const deleted = yield* context.tx.query(
        `delete from background where task = $1 and kind = $2 and key = $3
          returning task`,
        [action.task, action.kind, action.key],
      )
      if (deleted.length === 0) return false
      yield* unblock(context)
      return true
    }),
  )

/**
 * One step of a worker: it runs the oldest row. It gives false when no row
 * is left.
 */
export const workStep = Effect.gen(function* () {
  const database = yield* Database
  const [row] = yield* database.query(
    `select task, kind, key from background
      order by at, task collate "C", kind, key collate "C" limit 1`,
  )
  if (row === undefined) return false
  yield* runAction({
    task: String(row.task),
    kind: row.kind as BackgroundAction['kind'],
    key: String(row.key),
  })
  return true
})

// A task that is still blocked goes on once every task that it needs is
// finished: it appends `task.unblocked`, becomes open, and the walk enters
// its start. When a needed task was cancelled, it needs a decision. While a
// needed task is not finished, it stays blocked.
const unblock = Effect.fnUntraced(function* (context: TaskContext) {
  if (context.task.state !== 'blocked') return
  const needs = yield* needsOf(context.tx, context.task.id)
  if (needs.some(({ state }) => state === 'cancelled')) {
    return yield* needDecision(context, 'needed_task_cancelled', undefined)
  }
  if (needs.some(({ state }) => state !== 'finished')) return
  yield* context.append({ type: 'task.unblocked', payload: {}, actor: engine })
  yield* context.save({ state: 'open' })
  yield* walk(context)
})
