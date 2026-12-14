// A task as the store keeps it (see States and events in
// docs/design/implementation.md).

import { DateTime, Effect, Schema } from 'effect'
import type { Row, Statements } from './database.ts'
import { Trust } from './event.ts'
import { isId } from './ids.ts'
import { Name, storeInput } from './input.ts'
import { NotFoundError } from './not-found.ts'

export const TaskState = Schema.Literals([
  'open',
  'blocked',
  'waiting',
  'needs_decision',
  'finished',
  'cancelled',
])
export type TaskState = typeof TaskState.Type

/** What a task was created with. It never changes. */
export const TaskInputs = Schema.Struct({ body: Schema.String, trust: Trust })
export type TaskInputs = typeof TaskInputs.Type

export interface Task {
  readonly id: string
  readonly project: string
  /** Counts up within the project, for people: `<project>#<number>`. */
  readonly number: number
  /** The version of the definition snapshot that the task started with. */
  readonly definitionVersion: number
  readonly title: string
  readonly inputs: TaskInputs
  /** Set when the task is created. No function changes them. */
  readonly labels: ReadonlyArray<string>
  readonly state: TaskState
  readonly createdAt: DateTime.Utc
  readonly updatedAt: DateTime.Utc
}

// The highest number of a task: what the column of the number holds.
const highestNumber = 2_147_483_647

/** The columns of a task that `taskOf` reads. */
export const taskColumns =
  'id, project, number, definition_version, title, inputs, labels, state, created_at, updated_at'

/**
 * The id of the task that a text names: the id of a task, or the short form
 * `<name of the project>#<number>`. Any other text, and a text that names no
 * task, is a `NotFoundError`. Nothing that leaves the engine uses the short form.
 */
export const findTask = storeInput(
  Schema.Struct({ task: Name.task }),
  (_on: Statements, task: string) => ({ task }),
  Effect.fnUntraced(function* (
    { task: text }: { readonly task: string },
    on: Statements,
  ) {
    const short = /^(.+)#([1-9][0-9]{0,9})$/u.exec(text)
    const rows = isId('tsk', text)
      ? yield* on.query('select id from tasks where id = $1', [text])
      : // Why the limit: the column of the number holds no higher one, and
        // the database would answer a higher one with an error.
        short === null || Number(short[2]) > highestNumber
        ? []
        : yield* on.query(
            `select tasks.id from tasks join projects on projects.id = tasks.project
            where projects.name = $1 and tasks.number = $2`,
            [short[1], Number(short[2])],
          )
    const [row] = rows
    if (row === undefined) {
      return yield* new NotFoundError({
        what: 'task',
        id: text,
        message: `no task is named ${text}`,
      })
    }
    return String(row.id)
  }),
)

export function taskOf(row: Row): Task {
  return {
    id: String(row.id),
    project: String(row.project),
    number: Number(row.number),
    definitionVersion: Number(row.definition_version),
    title: String(row.title),
    inputs: row.inputs as TaskInputs,
    labels: row.labels as ReadonlyArray<string>,
    state: row.state as TaskState,
    createdAt: DateTime.makeUnsafe(row.created_at as Date),
    updatedAt: DateTime.makeUnsafe(row.updated_at as Date),
  }
}
