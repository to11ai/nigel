// A task as the store keeps it (see States and events in
// docs/design/implementation.md).

import { DateTime, Schema } from 'effect'
import type { Row } from './database.ts'
import { Trust } from './event.ts'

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
  readonly state: TaskState
  readonly createdAt: DateTime.Utc
  readonly updatedAt: DateTime.Utc
}

/** The columns of a task that `taskOf` reads. */
export const taskColumns =
  'id, project, number, definition_version, title, inputs, state, created_at, updated_at'

export function taskOf(row: Row): Task {
  return {
    id: String(row.id),
    project: String(row.project),
    number: Number(row.number),
    definitionVersion: Number(row.definition_version),
    title: String(row.title),
    inputs: row.inputs as TaskInputs,
    state: row.state as TaskState,
    createdAt: DateTime.makeUnsafe(row.created_at as Date),
    updatedAt: DateTime.makeUnsafe(row.updated_at as Date),
  }
}
