// The database service. It is the only code that imports the driver, and no
// type of the driver appears in its interface, so the driver can be replaced
// without touching the rest of the engine.

import { Context, Effect, Exit, Layer, Schema } from 'effect'
import { Client, DatabaseError as DriverError, Pool, type PoolClient } from 'pg'

/**
 * A statement failed, and the fault is an answer: the database or the driver
 * refused it, and it wrote nothing. `code` is the SQLSTATE of the database,
 * such as `42501` for a missing privilege or `55P03` for a lock that was not
 * granted. It is missing for a fault of the driver. A lost connection is a
 * `NoAnswerError`.
 */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()(
  'DatabaseError',
  {
    code: Schema.optional(Schema.String),
    /** The constraint that the statement broke, when it broke one. */
    constraint: Schema.optional(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * The connection to the database was lost or could not be opened, so the
 * database gave no answer: what the statement or the transaction would have
 * written was written or not, and the caller cannot tell. `code` is the
 * SQLSTATE of the server or the code of the system when there is one (see
 * `lostConnection`). Every other fault is a `DatabaseError`, an answer.
 */
export class NoAnswerError extends Schema.TaggedError<NoAnswerError>()(
  'NoAnswerError',
  {
    code: Schema.optional(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * What tells a lost connection from a fault that the database answered, read
 * from the installed driver, `pg` with `pg-pool`.
 *
 * - `states`: SQLSTATEs of a lost session: the connection exceptions of
 *   class `08`, and a session that an administrator (`57P01`) or a crash
 *   (`57P02`) ended or that a server does not take yet (`57P03`). Why not
 *   `08P01`, a protocol violation: the server also answers a statement with
 *   it and keeps the session.
 * - `system`: codes of the system that the driver passes on from its socket.
 * - `messages`: the faults that the driver makes itself when its connection
 *   ends or could not be opened in time. Why the text: the driver gives them
 *   no code. A test checks that each is still in the installed driver. A
 *   wait for a free connection of the pool, a statement that timed out on an
 *   open connection and a client that the engine closed are answers: they
 *   lost no connection.
 */
export const lostConnection = {
  states: [
    '08000',
    '08003',
    '08006',
    '08001',
    '08004',
    '08007',
    '57P01',
    '57P02',
    '57P03',
  ],
  system: [
    'ECONNREFUSED',
    'ECONNRESET',
    'ECONNABORTED',
    'EPIPE',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENETDOWN',
    'ENOTFOUND',
    'EAI_AGAIN',
  ],
  messages: {
    'pg/lib/client.js': [
      'Connection terminated unexpectedly',
      'Connection terminated',
      'Client has encountered a connection error and is not queryable',
      'timeout expired',
    ],
    'pg-pool/index.js': ['Connection terminated due to connection timeout'],
  },
} as const

export type Row = Readonly<Record<string, unknown>>

export interface Statements {
  /** Runs one statement. `$1`, `$2`, ... in the text name the parameters. */
  query(
    text: string,
    parameters?: ReadonlyArray<unknown>,
  ): Effect.Effect<ReadonlyArray<Row>, DatabaseError | NoAnswerError>
}

export class Database extends Context.Service<
  Database,
  Statements & {
    /** Ends when the dedicated notification session drops. */
    listen?(
      wake: (task: string) => void,
      ready: () => void,
    ): Effect.Effect<void>
    /**
     * Runs `body` on one connection inside a transaction. The transaction
     * commits when `body` succeeds, and it rolls back when `body` fails or is
     * interrupted.
     */
    transaction<A, E, R>(
      body: (tx: Statements) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | DatabaseError | NoAnswerError, R>
  }
>()('@nigel/engine/store/Database') {
  static readonly connect = Effect.fnUntraced(function* (address: string) {
    const pool = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const pool = new Pool({ connectionString: address })
        // Why: a connection that the server ends, as a forced drop of its
        // database does, would otherwise end the process. The pool listens
        // for errors only while a connection is idle, so each connection
        // gets a listener of its own as well.
        pool.on('error', () => {})
        pool.on('connect', (client) => client.on('error', () => {}))
        return pool
      }),
      (pool) => Effect.promise(() => pool.end()),
    )
    return Database.of({
      listen: (wake, ready) =>
        Effect.acquireUseRelease(
          Effect.sync(
            () =>
              new Client({
                connectionString: address,
                connectionTimeoutMillis: auxiliaryConnectMs,
              }),
          ),
          (client) =>
            Effect.callback<void>((resume) => {
              let closed = false
              const end = () => {
                if (!closed) resume(Effect.void)
                closed = true
              }
              client
                .on('error', end)
                .on('end', end)
                .on('notification', (message) => {
                  if (!closed && message.payload) wake(message.payload)
                })
              client
                .connect()
                .then(() => client.query('listen nigel_task'))
                .then(() => {
                  if (!closed) ready()
                }, end)
              return Effect.sync(() => {
                closed = true
              })
            }),
          (client) => Effect.promise(() => client.end()),
        ),
      query: (text, parameters) => run(pool, text, parameters),
      transaction: (body) =>
        Effect.acquireUseRelease(
          checkOut(pool),
          (client) =>
            Effect.gen(function* () {
              if (!backends.has(client)) {
                const [row] = yield* run(
                  client,
                  'select pg_backend_pid() as pid',
                )
                backends.set(client, Number(row?.pid))
              }
              yield* run(client, 'begin')
              const result = yield* body({
                query: (text, parameters) => run(client, text, parameters),
              })
              yield* run(client, 'commit')
              return result
            }),
          (client, exit) =>
            Exit.isSuccess(exit)
              ? Effect.sync(() => client.release())
              : cancelOnInterrupt(address, client, exit).pipe(
                  Effect.andThen(run(client, 'rollback')),
                  Effect.match({
                    onSuccess: () => client.release(),
                    // A connection whose rollback failed is not given out
                    // again.
                    onFailure: (error) => client.release(error),
                  }),
                ),
        ),
    })
  })

  static readonly layer = (address: string) =>
    Layer.effect(Database, Database.connect(address))

  /** Never pool or reconnect the session that owns the control plane. */
  static async claim(address: string) {
    const client = new Client({
      connectionString: address,
      connectionTimeoutMillis: auxiliaryConnectMs,
      query_timeout: auxiliaryConnectMs,
    })
    const ownership = Promise.withResolvers<'released' | 'lost'>()
    let lost = false
    const disconnected = () => {
      lost = true
      ownership.resolve('lost')
    }
    client.on('error', disconnected).on('end', disconnected)
    try {
      await client.connect()
      const result = await client.query(
        `select pg_try_advisory_lock(17479, 1) as acquired,
                pg_backend_pid() as backend,
                extract(epoch from pg_postmaster_start_time())::text as started,
                current_setting('nigel.launch_id', true) as launch,
                (select setting from pg_settings where name = 'data_directory') as directory`,
      )
      if (!result.rows[0].acquired) {
        await client.end()
        return undefined
      }
      return {
        backend: Number(result.rows[0].backend),
        directory: result.rows[0].directory as string | null,
        started: String(result.rows[0].started),
        launch: result.rows[0].launch as string | null,
        ownership: ownership.promise,
        get lost() {
          return lost
        },
        async release() {
          ownership.resolve('released')
          await client.end()
        },
      }
    } catch {
      await client.end()
      throw new Error('Cannot establish PostgreSQL ownership')
    }
  }
}

const run = (
  on: Pool | PoolClient | Client,
  text: string,
  parameters?: ReadonlyArray<unknown>,
) =>
  Effect.tryPromise({
    try: () => on.query(text, parameters === undefined ? [] : [...parameters]),
    catch: toDatabaseError,
  }).pipe(Effect.map((result): ReadonlyArray<Row> => result.rows))

// The process id on the server of each connection, read once per connection.
const backends = new WeakMap<PoolClient, number>()

// Why: an interrupt does not stop a statement that the server still runs, such
// as one that waits for a lock. The rollback would queue behind it and wait as
// long. So the statement is cancelled first, over a connection of its own and
// not one of the pool: the pool can be full of sessions that wait for the locks
// of this very transaction. A cancel that comes when no statement runs changes
// nothing, and a rollback that a cancel ends leaves a connection that is not
// given out again; the server then ends its transaction.
const auxiliaryConnectMs = 3_000

const cancelOnInterrupt = (
  address: string,
  client: PoolClient,
  exit: Exit.Exit<unknown, unknown>,
) => {
  const backend = backends.get(client)
  if (!Exit.hasInterrupts(exit) || backend === undefined) return Effect.void
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        // Why the limit: a cancel that cannot connect would otherwise hold
        // the connection of the transaction for good. Without the cancel the
        // rollback still comes, once the statement ends.
        const canceller = new Client({
          connectionString: address,
          connectionTimeoutMillis: auxiliaryConnectMs,
        })
        canceller.on('error', () => {})
        await canceller.connect()
        return canceller
      },
      catch: toDatabaseError,
    }),
    (canceller) => run(canceller, 'select pg_cancel_backend($1)', [backend]),
    (canceller) => Effect.promise(() => canceller.end()),
  ).pipe(Effect.ignore)
}

// Why it can be interrupted: with every connection of the pool taken, the
// checkout waits until one is free. A connection that comes after the
// interrupt goes back to the pool at once.
const checkOut = (pool: Pool) =>
  Effect.tryPromise({
    try: (signal) => {
      const connecting = pool.connect()
      signal.addEventListener('abort', () => {
        connecting.then(
          (client) => client.release(),
          () => {},
        )
      })
      return connecting
    },
    catch: toDatabaseError,
  }).pipe(Effect.interruptible)

const driverMessages: ReadonlySet<string> = new Set(
  Object.values(lostConnection.messages).flat(),
)
const lostStates: ReadonlySet<string> = new Set(lostConnection.states)
const systemCodes: ReadonlySet<string> = new Set(lostConnection.system)

const toDatabaseError = (cause: unknown): DatabaseError | NoAnswerError => {
  if (cause instanceof DriverError) {
    const code = cause.code
    return code !== undefined && lostStates.has(code)
      ? new NoAnswerError({ code, message: cause.message, cause })
      : new DatabaseError({
          code,
          constraint: cause.constraint,
          message: cause.message,
          cause,
        })
  }
  if (cause instanceof Error) {
    const code = (cause as { readonly code?: unknown }).code
    if (typeof code === 'string' && systemCodes.has(code)) {
      return new NoAnswerError({ code, message: cause.message, cause })
    }
    if (code === undefined && driverMessages.has(cause.message)) {
      return new NoAnswerError({ message: cause.message, cause })
    }
  }
  return new DatabaseError({ message: String(cause), cause })
}
