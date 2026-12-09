// The tasks that a task needs (see Tasks and the thread in
// docs/design/tasks-and-process.md): the locks that the creation of a task
// takes, and the rows that the end of a needed task writes for the tasks
// that it blocks.

import { DateTime, Effect } from 'effect'
import type { Statements } from '../store/database.ts'
import { findTask } from '../store/task.ts'
import type { TaskContext } from '../store/with-task.ts'
import { TaskRefusedError } from './errors.ts'

const refuse = (message: string) =>
  Effect.fail(new TaskRefusedError({ input: 'needs', message }))

/**
 * The needs of a new task of the project: ids of tasks or their short forms.
 * It locks each of those tasks, one at a time in the order of their ids, and
 * reads their state under the lock. It gives the ids, in that order, and
 * those that are not finished. A need that names no task of the project and
 * a need that was cancelled are refused.
 */
export const lockNeeds = Effect.fnUntraced(function* (
  tx: Statements,
  project: string,
  needs: ReadonlyArray<string>,
) {
  // The text that named each id, for the message of a refusal.
  const named = new Map<string, string>()
  for (const need of needs) {
    const id = yield* findTask(tx, need).pipe(
      Effect.catchTag('NotFoundError', () => Effect.succeed(undefined)),
    )
    if (id === undefined) {
      return yield* refuse(`${need} names no task of the project`)
    }
    if (!named.has(id)) named.set(id, need)
  }
  const ids = [...named.keys()].sort()
  const waiting: string[] = []
  const cancelled: string[] = []
  for (const id of ids) {
    // A task of another project is no need, and its lock is not taken.
    const [row] = yield* tx.query(
      'select state from tasks where id = $1 and project = $2 for update',
      [id, project],
    )
    if (row === undefined) {
      return yield* refuse(`${named.get(id)} names no task of the project`)
    }
    if (row.state === 'cancelled') cancelled.push(id)
    else if (row.state !== 'finished') waiting.push(id)
  }
  if (cancelled.length > 0) {
    return yield* refuse(
      `a task cannot need a cancelled task, and ${cancelled.join(', ')} ${cancelled.length === 1 ? 'is' : 'are'} cancelled`,
    )
  }
  return { needs: ids, waiting }
})

/**
 * Writes one `unblock` row for each blocked task that needs the task of the
 * change, which finishes or is cancelled. It reads those tasks and takes the
 * lock of none of them.
 */
export const wakeNeeding = (context: TaskContext) =>
  context.tx
    .query(
      `insert into background (task, kind, key, at)
       select id, 'unblock', $1, $2 from tasks
        where state = 'blocked' and needs ? $1`,
      [context.task.id, DateTime.toDate(context.at)],
    )
    .pipe(Effect.asVoid)

/**
 * The tasks that the task needs, in the order of their ids, each with its
 * state as it was last committed. It takes the lock of none of them.
 */
export const needsOf = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
) {
  return yield* tx.query(
    `select needed.id, needed.state
       from tasks, jsonb_array_elements_text(tasks.needs) as need (id)
       join tasks as needed on needed.id = need.id
      where tasks.id = $1
      order by needed.id collate "C"`,
    [task],
  )
})
