// Reading a thread. A client reads it from a cursor, and an event that is read
// holds no position.

import { Effect } from 'effect'
import { positionOf } from './cursor.ts'
import type { Row, Statements } from './database.ts'
import { defaults } from './defaults.ts'
import type { Actor, Event, Trust } from './event.ts'
import { NotFoundError } from './not-found.ts'

/** The columns of an event that `eventOf` reads. */
export const eventColumns =
  'task, position, cursor, class, type, v, actor, trust, run, attempt, payload, salt, payload_hash, prev_hash, hash_v, hash, at'

/**
 * An event as a client reads it. It leaves out the run, the attempt and the
 * salt when it has none.
 */
export function eventOf(row: Row): Event {
  return {
    hash_v: Number(row.hash_v),
    task: String(row.task),
    cursor: String(row.cursor),
    class: row.class as Event['class'],
    type: String(row.type),
    v: Number(row.v),
    ...(row.run === null ? {} : { run: String(row.run) }),
    ...(row.attempt === null ? {} : { attempt: Number(row.attempt) }),
    actor: row.actor as Actor,
    trust: row.trust as Trust,
    payload: row.payload,
    ...(row.salt === null ? {} : { salt: String(row.salt) }),
    payload_hash: String(row.payload_hash),
    prev_hash: String(row.prev_hash),
    hash: String(row.hash),
    at: (row.at as Date).toISOString(),
  }
}

export interface ReadOptions {
  /** A cursor that this task gave. The page starts after its event. */
  readonly after?: string | undefined
  /** One class alone. */
  readonly class?: Event['class'] | undefined
  /** The events of one page. */
  readonly limit?: number | undefined
}

/**
 * One page of a thread, oldest first, from its start or after a cursor. A
 * cursor that this task did not give is a `CursorError`. A client reads on
 * after the cursor of the last event of a page.
 */
export const readThread = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
  options: ReadOptions = {},
) {
  yield* taskExists(on, task)
  const after =
    options.after === undefined ? 0 : yield* positionOf(task, options.after)
  const rows = yield* rowsAfter(on, task, after, options)
  return rows.map(eventOf)
})

// The rows of one page of a thread, after a position, with their positions.
const rowsAfter = (
  on: Statements,
  task: string,
  after: number,
  options: ReadOptions,
) =>
  on.query(
    `select ${eventColumns} from events
      where task = $1 and position > $2 and ($3::text is null or class = $3)
      order by position limit $4`,
    [task, after, options.class ?? null, options.limit ?? defaults.thread.page],
  )

const taskExists = Effect.fnUntraced(function* (on: Statements, task: string) {
  const rows = yield* on.query('select 1 from tasks where id = $1', [task])
  if (rows.length === 0) {
    return yield* new NotFoundError({
      what: 'task',
      id: task,
      message: `no task has the id ${task}`,
    })
  }
})
