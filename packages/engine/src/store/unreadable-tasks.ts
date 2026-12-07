// The tasks that this engine cannot read. A task keeps its snapshot and its
// thread for as long as it lives, so an engine that does not read either
// refuses to start and names the tasks (see Upgrades in
// docs/design/implementation.md).

import { Effect } from 'effect'
import { ProjectFile } from '../definition/project.ts'
import type { Statements } from './database.ts'
import { eventTypes } from './event-types.ts'

/**
 * A task that this engine cannot read, and why: its snapshot has a version of
 * the definition schema that this engine does not read, or its thread holds
 * an event whose type and version the registry lacks.
 */
export type UnreadableTask =
  | {
      readonly task: string
      readonly reason: 'schema_version'
      readonly version: string
    }
  | {
      readonly task: string
      readonly reason: 'event'
      readonly type: string
      readonly v: number
    }

// The versions of the definition schema that this engine reads.
const schemaVersions: ReadonlyArray<string> = [
  ProjectFile.fields.schema.literal,
]

/**
 * Every task that has not ended and that this engine cannot read, by the id
 * of the task: first the version of its snapshot, then each type and version
 * of an event that the registry lacks. A task that has ended is not named.
 */
export const unreadableTasks = Effect.fnUntraced(function* (on: Statements) {
  const snapshots = yield* on.query(
    `select tasks.id as task, definitions.schema_version
       from tasks join definitions
         on definitions.project = tasks.project
        and definitions.version = tasks.definition_version
      where tasks.state not in ('finished', 'cancelled')
        and definitions.schema_version <> all ($1::text[])`,
    [schemaVersions],
  )
  const registered = Object.entries(eventTypes)
  const events = yield* on.query(
    `select distinct events.task, events.type collate "C" as type, events.v
       from events join tasks on tasks.id = events.task
      where tasks.state not in ('finished', 'cancelled')
        and not exists (
          select 1 from unnest($1::text[], $2::int[]) as known (type, v)
           where known.type = events.type and known.v = events.v)
      order by type, events.v`,
    [registered.map(([type]) => type), registered.map(([, entry]) => entry.v)],
  )
  const found: Array<UnreadableTask> = [
    ...snapshots.map(
      (row): UnreadableTask => ({
        task: String(row.task),
        reason: 'schema_version',
        version: String(row.schema_version),
      }),
    ),
    ...events.map(
      (row): UnreadableTask => ({
        task: String(row.task),
        reason: 'event',
        type: String(row.type),
        v: Number(row.v),
      }),
    ),
  ]
  // A stable sort, so the snapshot comes first within a task, and then the
  // events in the order of their types.
  return found.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0))
})
