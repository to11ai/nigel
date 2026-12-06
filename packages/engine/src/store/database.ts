// The database service. It is the only code that imports the driver, and no
// type of the driver appears in its interface, so the driver can be replaced
// without touching the rest of the engine.

import { Context, Effect, Exit, Layer, Schema } from 'effect'
import { DatabaseError as DriverError, Pool, type PoolClient } from 'pg'

/**
 * A statement failed, or the database could not be reached. `code` is the
 * SQLSTATE of the database, such as `42501` for a missing privilege or `55P03`
 * for a lock that was not granted. It is missing when the database did not
 * answer.
 */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()(
  'DatabaseError',
  {
    code: Schema.optional(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type Row = Readonly<Record<string, unknown>>

export interface Statements {
  /** Runs one statement. `$1`, `$2`, ... in the text name the parameters. */
  query(
    text: string,
    parameters?: ReadonlyArray<unknown>,
  ): Effect.Effect<ReadonlyArray<Row>, DatabaseError>
}

export class Database extends Context.Service<
  Database,
  Statements & {
    /**
     * Runs `body` on one connection inside a transaction. The transaction
     * commits when `body` succeeds, and it rolls back when `body` fails or is
     * interrupted.
     */
    transaction<A, E, R>(
      body: (tx: Statements) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | DatabaseError, R>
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
      query: (text, parameters) => run(pool, text, parameters),
      transaction: (body) =>
        Effect.acquireUseRelease(
          checkOut(pool),
          (client) =>
            Effect.gen(function* () {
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
              : run(client, 'rollback').pipe(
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
}

const run = (
  on: Pool | PoolClient,
  text: string,
  parameters?: ReadonlyArray<unknown>,
) =>
  Effect.tryPromise({
    try: () => on.query(text, parameters === undefined ? [] : [...parameters]),
    catch: toDatabaseError,
  }).pipe(Effect.map((result): ReadonlyArray<Row> => result.rows))

const checkOut = (pool: Pool) =>
  Effect.tryPromise({ try: () => pool.connect(), catch: toDatabaseError })

const toDatabaseError = (cause: unknown) =>
  cause instanceof DriverError
    ? new DatabaseError({ code: cause.code, message: cause.message, cause })
    : new DatabaseError({ message: String(cause), cause })
