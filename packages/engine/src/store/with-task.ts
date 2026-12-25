// A change to a task. It happens under the lock of the task, and the change
// and its events commit in one transaction. The rules are in AGENTS.md and in
// docs/internals/transactions.md: no input or output under the lock,
// every change appends an event, and the time is read once after the lock.

import { DateTime, Effect, Exit, Schema } from 'effect'
import { Admission } from '../runs/admission.ts'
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
import {
  Database,
  type DatabaseError,
  type NoAnswerError,
  type Row,
  type Statements,
} from './database.ts'
import { defaults } from './defaults.ts'
import type { Actor, Event, HashedEvent, Trust } from './event.ts'
import { type EventType, eventTypeOf, type PayloadOf } from './event-types.ts'
import { eventHash, newSalt, saltedHash } from './hash.ts'
import { isId, newId } from './ids.ts'
import { NotFoundError } from './not-found.ts'
import {
  type Task,
  type TaskInputs,
  type TaskState,
  taskColumns,
  taskOf,
} from './task.ts'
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

/**
 * A copy that a removal emptied, as the task keeps it. A removed title, body
 * or result is `decided` once a move decided how the task goes on without
 * it. Why with the task: the entry of `payload.removed` stays as it is,
 * because its schema refuses another member.
 */
export type KeptCopy =
  | Exclude<Emptied, { readonly what: Decidable }>
  | (Extract<Emptied, { readonly what: Decidable }> & {
      readonly decided?: true
    })
type Emptied = PayloadOf<'payload.removed'>['emptied'][number]
type Decidable = 'title' | 'body' | 'result'

/** The fields of a task that a change can save. */
export interface TaskPatch {
  readonly title?: string
  readonly state?: TaskState
  /** The stage at which the task stands. */
  readonly stage?: string | null
  /** The count of the entries of each stage. */
  readonly visits?: Readonly<Record<string, number>>
  /** The stage at which the course of the task begins. */
  readonly course?: string
  /** What became of each stage in the current round. */
  readonly verdicts?: Readonly<Record<string, string>>
  /** The round of each loop that the task entered. */
  readonly rounds?: Readonly<Record<string, number>>
  /** Why the task needs a decision, or null. */
  readonly reason?: string | null
  /** The latest result of each stage. */
  readonly results?: Readonly<Record<string, unknown>>
  /** The copies that removals emptied, in their order. */
  readonly emptied?: ReadonlyArray<KeptCopy>
  /** The active time of the task in milliseconds. */
  readonly activeMs?: number
  /** The limit of the active time that a raise set, in milliseconds. */
  readonly timeLimitMs?: number
}

const patchColumns = {
  title: 'title',
  state: 'state',
  stage: 'stage',
  visits: 'visits',
  course: 'course',
  verdicts: 'verdicts',
  rounds: 'rounds',
  timeLimitMs: 'time_limit_ms',
  reason: 'reason',
  results: 'results',
  emptied: 'emptied',
  activeMs: 'active_ms',
} as const satisfies Record<keyof TaskPatch, string>

/** What the body of a change gets. */
export interface TaskContext {
  /** Retire a stopped attempt, or hold all dispatch when it might still act. */
  readonly endExecution: (stopped?: { run: string; attempt: number }) => void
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
  ) => Effect.Effect<Event, CanonicalError | DatabaseError | NoAnswerError>
  /** Writes a patch of the task and the time of the last change. */
  readonly save: (
    patch: TaskPatch,
  ) => Effect.Effect<void, DatabaseError | NoAnswerError>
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

// The members of the payload of an event that ends an attempt which hold the
// stream chain of the attempt.
const chainMembers = ['stream_events', 'stream_hash'] as const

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
  E | NotFoundError | DatabaseError | NoAnswerError,
  Database | TransactionClock | Admission
> {
  return Effect.gen(function* () {
    const database = yield* Database
    const clock = yield* TransactionClock
    const admission = yield* Admission
    let finish: (() => void) | undefined
    const endExecution: TaskContext['endExecution'] = (stopped) => {
      if (stopped) admission.close(stopped.run, stopped.attempt)
      else finish ??= admission.hold(task)
    }
    const transaction = database.transaction((tx) =>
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
        const change = changeOf(row, at)
        const result = yield* body(contextOf(tx, change, row, endExecution))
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
    // Why outside the body: the writer counts until commit or rollback has
    // returned, including a lost answer and interruption.
    return yield* Effect.ensuring(
      transaction,
      Effect.sync(() => finish?.()),
    )
  })
}

/** What a new task is created with. */
export interface NewTaskFields {
  /** The control plane allocates the id before streaming task inputs. */
  readonly uploadId?: string | undefined
  readonly title: string
  readonly inputs: TaskInputs
  readonly labels: ReadonlyArray<string>
  /** The ids of the tasks of the project that it needs. */
  readonly needs: ReadonlyArray<string>
  /** The version of the definition snapshot of the project that it keeps. */
  readonly definitionVersion: number
}

/** A project, locked by the creation of a task. */
export interface LockedProject {
  readonly id: string
  readonly name: string
  /** The version of its active snapshot, or nothing before the first apply. */
  readonly activeVersion: number | undefined
}

/** What the body of a creation gets. */
export interface NewTaskContext {
  /** The connection of the transaction. */
  readonly tx: Statements
  readonly project: LockedProject
  /** The time of the creation, read once after the lock was taken. */
  readonly at: DateTime.Utc
  /**
   * Inserts the task with the next number of the project and a new id, and
   * gives the context of a change to it. The body appends at least one event
   * to it. A body calls it once at most.
   */
  readonly insert: (
    fields: NewTaskFields,
  ) => Effect.Effect<TaskContext, DatabaseError | NoAnswerError>
}

/**
 * Locks the project that its id or its name names, reads the time once and
 * runs `body`, which can insert a new task of the project, all in one
 * transaction. The number of the task is the next one of the project, taken
 * under the lock of the project row. A project that is not there is a
 * `NotFoundError`. When `body` fails or is interrupted, nothing is written. A
 * body that inserted a task and appended nothing to it is a fault of the
 * engine.
 *
 * Why a function of its own: `withTask` locks a task that is there. Why the
 * body takes no service: as for `withTask`, no input or output happens under
 * the lock of a task.
 */
export function withNewTask<A, E>(
  project: string,
  body: (context: NewTaskContext) => Effect.Effect<A, E>,
): Effect.Effect<
  A,
  E | NotFoundError | DatabaseError | NoAnswerError,
  Database | TransactionClock
> {
  return Effect.gen(function* () {
    const database = yield* Database
    const clock = yield* TransactionClock
    return yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const [locked] = yield* tx.query(
          `select id, name, active_version, last_number from projects
            where ${isId('prj', project) ? 'id' : 'name'} = $1 for update`,
          [project],
        )
        if (locked === undefined) {
          return yield* new NotFoundError({
            what: 'project',
            id: project,
            message: `no project has the id or the name ${project}`,
          })
        }
        const at = yield* clock.time(tx)
        let change: Change | undefined
        const result = yield* body({
          tx,
          at,
          project: {
            id: String(locked.id),
            name: String(locked.name),
            activeVersion:
              locked.active_version === null
                ? undefined
                : Number(locked.active_version),
          },
          insert: (fields) =>
            Effect.gen(function* () {
              if (change !== undefined) {
                return yield* Effect.die(
                  new Error('a creation inserts one task'),
                )
              }
              const number = Number(locked.last_number) + 1
              const id = fields.uploadId ?? (yield* newId('tsk', at))
              // Why a shared lock: cleanup can wait for an invisible insert
              // without making creations wait on each other on a hash collision.
              if (fields.uploadId)
                yield* tx.query(
                  'select pg_advisory_xact_lock_shared(hashtextextended($1, 0))',
                  [id],
                )
              yield* tx.query(
                'update projects set last_number = $2 where id = $1',
                [locked.id, number],
              )
              const [row] = yield* tx.query(
                `insert into tasks
                   (id, project, number, definition_version, title, inputs,
                    labels, needs, state, created_at, updated_at)
                 values ($1, $2, $3, $4, $5, $6, $7, $9, 'open', $8, $8)
                 returning ${taskColumns}, next_position, process_hash`,
                [
                  id,
                  locked.id,
                  number,
                  fields.definitionVersion,
                  fields.title,
                  JSON.stringify(fields.inputs),
                  JSON.stringify(fields.labels),
                  DateTime.toDate(at),
                  JSON.stringify(fields.needs),
                ],
              )
              const inserted = row as Row
              change = changeOf(inserted, at)
              return contextOf(tx, change, inserted)
            }),
        })
        if (change !== undefined && change.appended === 0) {
          return yield* Effect.die(
            new Error(
              `the creation of the task ${change.task} appended no event`,
            ),
          )
        }
        return result
      }),
    )
  })
}

// A change that has done nothing yet, to the task of the row.
const changeOf = (row: Row, at: DateTime.Utc): Change => ({
  task: String(row.id),
  at,
  saved: false,
  appended: 0,
  nextPosition: Number(row.next_position),
  processHash: row.process_hash === null ? zeros : String(row.process_hash),
  stored: new Map(),
})

// The context of a change to the task of the row.
const contextOf = (
  tx: Statements,
  change: Change,
  row: Row,
  endExecution: TaskContext['endExecution'] = () => {
    throw new Error('a new task cannot have a running attempt')
  },
): TaskContext => ({
  endExecution,
  tx,
  task: taskOf(row),
  at: change.at,
  append: (event) => append(tx, change, event),
  save: (patch) => save(tx, change, patch),
  store: (text, options) => store(change, text, options),
})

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
          // A map is written as JSON: the driver would write a list as an
          // array of the database.
          ...fields.map(([, value]) =>
            typeof value === 'object' && value !== null
              ? JSON.stringify(value)
              : value,
          ),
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
  // The run that the event names, locked after the task. Why every event:
  // a removal of the event gives up the transcripts of the run that it
  // names, so a run of another task would lose them.
  const opens = event.type === 'run.started'
  const run = yield* lockRun(tx, change.task, event.run)
  if (event.run !== undefined && run === undefined) {
    return yield* Effect.die(
      new Error(
        `the event ${event.type} names the run ${event.run}, which is no run of the task ${change.task}`,
      ),
    )
  }
  const attempt = event.attempt
  if (
    opens &&
    (run === undefined ||
      attempt === undefined ||
      (run.attempt !== undefined && attempt <= run.attempt))
  ) {
    return yield* Effect.die(
      new Error(
        `the run.started event of the attempt ${attempt} of the run ${event.run} does not start the newest attempt of a run of the task ${change.task}`,
      ),
    )
  }
  // Why: the run holds the chain of one attempt. A new attempt would take
  // its place, and the end of the attempt before could no longer hold its
  // number and its last hash.
  if (opens && run?.open === true) {
    return yield* Effect.die(
      new Error(
        `the run.started event of the attempt ${attempt} of the run ${run.id} comes while the attempt ${run.attempt} is open`,
      ),
    )
  }
  // The two members of the chain are written here and by no caller.
  if (type.endsAttempt) {
    const given = chainMembers.filter(
      (member) =>
        typeof event.payload === 'object' &&
        event.payload !== null &&
        member in event.payload,
    )
    if (given.length > 0) {
      return yield* Effect.die(
        new Error(
          `the caller of ${event.type} gave ${given.join(' and ')}, which append alone writes`,
        ),
      )
    }
  }
  if (type.class === 'stream') {
    const fault =
      run === undefined
        ? `names no run of the task ${change.task}`
        : run.attempt !== attempt
          ? `is not of the newest attempt of the run ${run.id}`
          : !run.open
            ? `of the attempt ${attempt} of the run ${run.id} has no open chain`
            : undefined
    if (fault !== undefined) {
      return yield* Effect.die(
        new Error(`the stream event ${event.type} ${fault}`),
      )
    }
  }
  // An event that ends an attempt names a run of the task and its newest
  // attempt. A run that was never started has no attempt yet: its end names
  // none, and it holds neither member of the chain.
  if (type.endsAttempt) {
    const fault =
      run === undefined
        ? `names no run of the task ${change.task}`
        : run.attempt === undefined && attempt !== undefined
          ? `names the attempt ${attempt} of the run ${run.id}, which never started`
          : run.attempt !== attempt
            ? `is not of the newest attempt of the run ${run.id}`
            : undefined
    if (fault !== undefined) {
      return yield* Effect.die(
        new Error(`the end of an attempt ${event.type} ${fault}`),
      )
    }
  }
  // An event that ends an attempt whose chain is open holds the number of
  // the stream events of the attempt and the end of its chain.
  const ends =
    type.endsAttempt && run?.open === true && run.attempt === attempt
      ? run
      : undefined
  const payload: unknown =
    ends === undefined
      ? event.payload
      : {
          ...(event.payload as object),
          stream_events: ends.count,
          stream_hash: ends.end,
        }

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
  // process event of the task, and a stream event the end of the chain of
  // its attempt.
  const prev_hash =
    type.class === 'stream' && run !== undefined ? run.end : change.processHash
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
  if (type.class === 'process') change.processHash = hash
  change.appended += 1
  // The new end of the stream chain. Nothing but `append` writes it.
  if (opens) {
    yield* tx.query(
      `update runs set attempt = $2, stream_hash = $3, stream_events = 0,
              stream_open = true
        where id = $1`,
      [event.run, attempt, hash],
    )
    yield* tx.query(
      `insert into transcripts (run, attempt, task, state)
       values ($1, $2, $3, 'stored')`,
      [event.run, attempt, change.task],
    )
  } else if (type.class === 'stream') {
    yield* tx.query(
      `update runs set stream_hash = $2, stream_events = stream_events + 1
        where id = $1`,
      [event.run, hash],
    )
  } else if (ends !== undefined) {
    yield* tx.query('update runs set stream_open = false where id = $1', [
      ends.id,
    ])
    // Retire outstanding messages without confirming delivery. Why: the
    // next attempt learns the thread from its prompt, and only a runner
    // can confirm what reached the session that ended.
    yield* tx.query(
      `update steering set delivered_at = $2
        where run = $1 and delivered_at is null`,
      [ends.id, DateTime.toDate(change.at)],
    )
  }
  // PostgreSQL folds identical notifications in one transaction at commit.
  yield* tx.query(
    `update tasks set next_position = $2, process_hash = $3, updated_at = $4
      where id = $1 returning pg_notify('nigel_task', id)`,
    [
      change.task,
      change.nextPosition,
      change.processHash,
      DateTime.toDate(change.at),
    ],
  )
  return { ...hashed, payload, salt, hash } satisfies Event
})

// The stream chain of the newest attempt of a run.
interface RunChain {
  readonly id: string
  /** The newest attempt, or nothing before the first one started. */
  readonly attempt: number | undefined
  readonly end: string
  readonly count: number
  readonly open: boolean
}

// Locks the row of a run of the task, which the caller locked before, and
// gives its chain. A run that is not there, or of another task, gives none.
const lockRun = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  run: string | undefined,
) {
  if (run === undefined) return undefined
  const [row] = yield* tx.query(
    `select attempt, stream_hash, stream_events, stream_open from runs
      where id = $1 and task = $2 for update`,
    [run, task],
  )
  if (row === undefined) return undefined
  return {
    id: run,
    attempt: row.attempt === null ? undefined : Number(row.attempt),
    end: String(row.stream_hash),
    count: Number(row.stream_events),
    open: row.stream_open === true,
  } satisfies RunChain
})
