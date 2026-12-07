// A change to a task. It happens under the lock of the task, and the change
// and its events commit in one transaction. The rules are in AGENTS.md and in
// docs/design/implementation.md: no input or output under the lock,
// every change appends an event, and the time is read once after the lock.

import { DateTime, Effect, Exit, Schema } from 'effect'
import { type CanonicalError, canonical } from './canonical.ts'
import {
  type ContentReference,
  type StoredText,
  type StoreOptions,
  storedText,
  unstoredMember,
  writeReferences,
} from './content.ts'
import { cursorOf } from './cursor.ts'
import { Database, type DatabaseError, type Statements } from './database.ts'
import { defaults } from './defaults.ts'
import type { Actor, Event, HashedEvent, Trust } from './event.ts'
import { type EventType, eventTypeOf, type PayloadOf } from './event-types.ts'
import { eventHash, newSalt, saltedHash } from './hash.ts'
import { NotFoundError } from './not-found.ts'
import { type Task, type TaskState, taskColumns, taskOf } from './task.ts'
import { TransactionClock } from './transaction-clock.ts'

/** An event that a change appends. The control plane sets the actor. */
export interface NewEvent<T extends EventType = EventType> {
  readonly type: T
  readonly payload: PayloadOf<T>
  readonly actor: Actor
  /** Who wrote the text. `external` when the caller gives none. */
  readonly trust?: Trust
  readonly run?: string
  readonly attempt?: number
}

/** The fields of a task that a change can save. */
export interface TaskPatch {
  readonly title?: string
  readonly state?: TaskState
}

const patchColumns = {
  title: 'title',
  state: 'state',
} as const satisfies Record<keyof TaskPatch, string>

/** What the body of a change gets. */
export interface TaskContext {
  /** The connection of the transaction. */
  readonly tx: Statements
  /** The task as it was when the lock was taken. */
  readonly task: Task
  /** The time of the change, read once after the lock was taken. */
  readonly at: DateTime.Utc
  /**
   * Appends an event with the time of the change. The events of one change
   * take the order of the calls, so a body appends one after another.
   */
  readonly append: <T extends EventType>(
    event: NewEvent<T>,
  ) => Effect.Effect<Event, CanonicalError | DatabaseError>
  /** Writes a patch of the task and the time of the last change. */
  readonly save: (patch: TaskPatch) => Effect.Effect<void, DatabaseError>
  /**
   * Gives the reference of a text, which a payload holds in its place. It
   * writes nothing: an event of this change that refers to the text writes
   * it, and a text that no event refers to is never written.
   */
  readonly store: (
    text: string,
    options?: StoreOptions,
  ) => Effect.Effect<ContentReference>
}

// What a change has done so far, and the ends of the chains of the task.
interface Change {
  readonly task: string
  readonly at: DateTime.Utc
  saved: boolean
  appended: number
  nextPosition: number
  processHash: string
  // The texts that `store` gave a reference for, by their digest.
  readonly stored: Map<string, StoredText>
}

// The hash before the first process event of a thread.
const zeros = '0'.repeat(64)

/**
 * Locks the task, reads the time once and runs `body` with the context of the
 * change, all in one transaction. A task that is not there is a
 * `NotFoundError`. When `body` fails or is interrupted, nothing is written. A
 * body that saved the task and appended nothing is a fault of the engine.
 *
 * Why the body takes no service: no input or output happens while the lock of
 * a task is held, so everything that the body needs comes through the context
 * or is read before. The type check then refuses a body that asks for a file
 * system, an HTTP client or a plug-in.
 */
export function withTask<A, E>(
  task: string,
  body: (context: TaskContext) => Effect.Effect<A, E>,
): Effect.Effect<
  A,
  E | NotFoundError | DatabaseError,
  Database | TransactionClock
> {
  return Effect.gen(function* () {
    const database = yield* Database
    const clock = yield* TransactionClock
    return yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx.query(
          `select ${taskColumns}, next_position, process_hash
             from tasks where id = $1 for update`,
          [task],
        )
        if (row === undefined) {
          return yield* new NotFoundError({
            what: 'task',
            id: task,
            message: `no task has the id ${task}`,
          })
        }
        const at = yield* clock.time(tx)
        const change: Change = {
          task,
          at,
          saved: false,
          appended: 0,
          nextPosition: Number(row.next_position),
          processHash:
            row.process_hash === null ? zeros : String(row.process_hash),
          stored: new Map(),
        }
        const result = yield* body({
          tx,
          task: taskOf(row),
          at,
          append: (event) => append(tx, change, event),
          save: (patch) => save(tx, change, patch),
          store: (text, options) => store(change, text, options),
        })
        if (change.saved && change.appended === 0) {
          return yield* Effect.die(
            new Error(
              `the change to the task ${task} saved the task and appended no event`,
            ),
          )
        }
        return result
      }),
    )
  })
}

const save = (tx: Statements, change: Change, patch: TaskPatch) =>
  Effect.suspend(() => {
    change.saved = true
    const fields = Object.entries(patch).filter(
      ([, value]) => value !== undefined,
    )
    const assignments = fields.map(
      ([field], index) =>
        `${patchColumns[field as keyof TaskPatch]} = $${index + 3}`,
    )
    return tx
      .query(
        `update tasks set ${[...assignments, 'updated_at = $2'].join(', ')}
          where id = $1`,
        [
          change.task,
          DateTime.toDate(change.at),
          ...fields.map(([, value]) => value),
        ],
      )
      .pipe(Effect.asVoid)
  })

const store = (change: Change, text: string, options?: StoreOptions) =>
  Effect.map(storedText(text, options), (stored) => {
    change.stored.set(stored.digest, stored)
    return { digest: stored.digest, size: stored.size }
  })

const append = Effect.fnUntraced(function* (
  tx: Statements,
  change: Change,
  event: NewEvent,
) {
  // A type that is not registered is a fault of the engine.
  const type = eventTypeOf(event.type)
  if (type === undefined) {
    return yield* Effect.die(
      new Error(`the event type ${event.type} is not registered`),
    )
  }
  const payload: unknown = event.payload

  // The payload fits the schema of its type, and an unknown member is a
  // fault of the engine.
  const fits = Schema.decodeUnknownExit(type.payload as Schema.Codec<unknown>, {
    onExcessProperty: 'error',
  })(payload)
  if (Exit.isFailure(fits)) {
    return yield* Effect.die(
      new Error(`the payload of ${event.type} does not fit its schema`, {
        cause: fits.cause,
      }),
    )
  }

  // A reference comes from `store` of this change, so that its content is
  // written with it. Another one is a fault of the engine.
  const unstored = unstoredMember(payload, type.references ?? [], change.stored)
  if (unstored !== undefined) {
    return yield* Effect.die(
      new Error(
        `the member ${unstored} of the payload of ${event.type} refers to a content that this change did not store`,
      ),
    )
  }

  // The canonical form of the payload, so a payload that the form refuses
  // leaves no event. A form above the limit is a fault of the caller: the
  // code that takes a text checks its size when the text is handed in.
  const form = yield* canonical(payload)
  if (Buffer.byteLength(form, 'utf8') > defaults.thread.payload) {
    return yield* Effect.die(
      new Error(
        `the payload of ${event.type} is longer than ${defaults.thread.payload} bytes in its canonical form`,
      ),
    )
  }

  // The position, the salt, the cursor and the three hashes.
  const position = change.nextPosition
  const salt = yield* newSalt
  const payload_hash = saltedHash(salt, form)
  // The event before it in its chain. A process event names the newest
  // process event of the task.
  if (type.class !== 'process') {
    return yield* Effect.die(
      new Error(`no chain takes the stream event ${event.type}`),
    )
  }
  const prev_hash = change.processHash
  const hashed: HashedEvent = {
    hash_v: 1,
    task: change.task,
    cursor: cursorOf(change.task, position),
    class: type.class,
    type: event.type,
    v: type.v,
    ...(event.run === undefined ? {} : { run: event.run }),
    ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
    actor: event.actor,
    trust: event.trust ?? 'external',
    payload_hash,
    prev_hash,
    at: DateTime.formatIso(change.at),
  }
  const hash = yield* eventHash(hashed)

  // The event, with the time of the change, and the new ends of the task.
  yield* tx.query(
    `insert into events
       (task, position, cursor, class, type, v, actor, trust, run, attempt,
        payload, salt, payload_hash, prev_hash, hash_v, hash, at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
             $16, $17)`,
    [
      hashed.task,
      position,
      hashed.cursor,
      hashed.class,
      hashed.type,
      hashed.v,
      JSON.stringify(hashed.actor),
      hashed.trust,
      hashed.run ?? null,
      hashed.attempt ?? null,
      JSON.stringify(payload),
      salt,
      payload_hash,
      prev_hash,
      hashed.hash_v,
      hash,
      DateTime.toDate(change.at),
    ],
  )
  // Each reference of the payload to a text that `store` gave.
  yield* writeReferences(tx, change.task, position, payload, change.stored)
  change.nextPosition = position + 1
  change.processHash = hash
  change.appended += 1
  yield* tx.query(
    `update tasks set next_position = $2, process_hash = $3, updated_at = $4
      where id = $1`,
    [
      change.task,
      change.nextPosition,
      change.processHash,
      DateTime.toDate(change.at),
    ],
  )
  return { ...hashed, payload, salt, hash } satisfies Event
})
