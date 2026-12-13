// Retention. `retention.stream` of the active definition of a project says
// how long the stream events and the raw transcripts of a task that has ended
// are kept. After that time the engine deletes them, and the thread says what
// it deleted (see How long events are kept in
// docs/design/tasks-and-process.md#the-event-contract).

import { DateTime, Effect } from 'effect'
import type { Admission } from '../runs/admission.ts'
import type { CanonicalError } from './canonical.ts'
import { deleteUnreferenced } from './content.ts'
import {
  Database,
  type DatabaseError,
  type NoAnswerError,
  type Statements,
} from './database.ts'
import type { Actor } from './event.ts'
import type { NotFoundError } from './not-found.ts'
import { activeDefinition } from './snapshots.ts'
import { TransactionClock } from './transaction-clock.ts'
import { withTask } from './with-task.ts'

const engine: Actor = { kind: 'engine', id: 'engine' }

/**
 * Deletes the stream events of every task that has ended longer ago than the
 * time that the active definition of its project sets, and gives up its raw
 * transcripts. Each task gets a change of its own, which appends
 * `retention.applied`. It replies with the number of those tasks. A project
 * that sets no time keeps the output of its tasks.
 */
export const applyRetention = Effect.fnUntraced(function* (): Effect.fn.Return<
  number,
  CanonicalError | NotFoundError | DatabaseError | NoAnswerError,
  Database | TransactionClock | Admission
> {
  const database = yield* Database
  const clock = yield* TransactionClock
  const projects = yield* database.query(
    'select id from projects where active_version is not null order by id',
  )
  let applied = 0
  for (const project of projects) {
    const snapshot = yield* activeDefinition(database, String(project.id))
    const keepMillis = snapshot?.definition.project.retention.stream
    if (keepMillis === undefined) continue
    // The tasks that look due, found without a lock, with the time read in
    // the same transaction. The change of each task checks again under its
    // lock.
    const due = yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const now = yield* clock.time(tx)
        return yield* tx.query(
          `select id from tasks
            where project = $1 and state in ('finished', 'cancelled')
              and stream_deleted_at is null
              and (select max(at) from events
                    where task = tasks.id
                      and type in ('task.finished', 'task.cancelled')) <= $2
            order by id`,
          [
            project.id,
            DateTime.toDate(
              DateTime.subtract(now, { milliseconds: keepMillis }),
            ),
          ],
        )
      }),
    )
    for (const task of due) {
      if (yield* retainTask(String(task.id))) applied += 1
    }
  }
  return applied
})

// Deletes the output of one task in a change of its own, when under its lock
// it has still ended, none of its attempts is open, its output was not
// deleted and the time has passed that its project sets by then. Gives
// whether it deleted.
const retainTask = (task: string) =>
  withTask(task, ({ tx, task: current, at, append }) =>
    Effect.gen(function* () {
      if (current.state !== 'finished' && current.state !== 'cancelled') {
        return false
      }
      // Why the time is read again: an apply can stop retention or set a
      // longer time while the round waits for the lock of the task. Reading
      // a snapshot reads the database alone.
      const snapshot = yield* activeDefinition(tx, current.project)
      const keepMillis = snapshot?.definition.project.retention.stream
      if (keepMillis === undefined) return false
      // Why: an open attempt has no end that holds the number and the last
      // hash of its output, so the thread could not say what was deleted.
      const open = yield* tx.query(
        'select 1 from runs where task = $1 and stream_open limit 1',
        [task],
      )
      if (open.length > 0) return false
      const [row] = yield* tx.query(
        `select stream_deleted_at,
                (select max(at) from events
                  where task = tasks.id
                    and type in ('task.finished', 'task.cancelled')) as ended
           from tasks where id = $1`,
        [task],
      )
      const ended = row?.ended as Date | null | undefined
      if (
        row?.stream_deleted_at !== null ||
        ended == null ||
        ended.getTime() + keepMillis > DateTime.toEpochMillis(at)
      ) {
        return false
      }
      const { count, digests } = yield* streamOutput(tx, task)
      const transcripts = yield* tx.query(
        `update transcripts set state = 'unwanted'
          where task = $1 and state = 'stored'
          returning run`,
        [task],
      )
      yield* append({
        type: 'retention.applied',
        payload: {
          deleted: { stream_events: count, transcripts: transcripts.length },
        },
        actor: engine,
      })
      const [deleted] = yield* tx.query(
        'select delete_stream_events($1) as deleted',
        [task],
      )
      if (Number(deleted?.deleted) !== count) {
        return yield* Effect.die(
          new Error(
            `retention deleted ${String(deleted?.deleted)} stream events of the task ${task} and counted ${count} before`,
          ),
        )
      }
      yield* deleteUnreferenced(tx, task, digests)
      return true
    }),
  )

// The number of the stream events of a task and the digests of the contents
// that they refer to.
const streamOutput = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
) {
  const [row] = yield* tx.query(
    `select count(*)::int as count from events
      where task = $1 and class = 'stream'`,
    [task],
  )
  const digests = yield* tx.query(
    `select distinct r.digest from event_contents r
       join events e on e.task = r.task and e.position = r.position
      where e.task = $1 and e.class = 'stream'
      order by r.digest`,
    [task],
  )
  return {
    count: Number(row?.count),
    digests: digests.map((digest) => String(digest.digest)),
  }
})
