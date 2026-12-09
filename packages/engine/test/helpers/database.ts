import { randomBytes } from 'node:crypto'
import { Context, Effect, Layer } from 'effect'
import { inject, type ProvidedContext } from 'vitest'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { driftOf, forget } from './fold.ts'

export interface TestDatabaseService {
  readonly name: string
  /** Logs in as the owner role, `nigel_owner`. */
  readonly owner: Database['Service']
  /** Logs in as the role of the control plane, `nigel_app`. */
  readonly app: Database['Service']
}

/**
 * A fresh database with a random name, on which the migrations that ship have
 * run with the owner role. It is dropped, with its connections, when the
 * scope closes: at the end of the test for `it.effect`, and at the end of the
 * block for `layer(TestDatabase.layer)`.
 */
export const testDatabase = Effect.suspend(() => testDatabaseUpTo())

/**
 * A fresh database as `testDatabase` makes it, on which only the migrations
 * up to the one of that name have run, for a test of an upgrade. The rest
 * runs with `migrate(yield* readMigrations)`.
 */
export const testDatabaseUpTo = (last?: string) =>
  Effect.gen(function* () {
    // The name is hex behind a fixed prefix, so it needs no quoting.
    const name = `t_${randomBytes(6).toString('hex')}`
    // Why the connections come before the database: the scope closes in the
    // reverse order, so the forced drop runs first and ends a statement that
    // still hangs, which closing the connections would wait for. The
    // connections open only with their first statement.
    const owner = deadlockIsDefect(
      yield* Database.connect(inDatabase('databaseOwnerAddress', name)),
    )
    const app = deadlockIsDefect(
      yield* Database.connect(inDatabase('databaseAppAddress', name)),
    )
    yield* Effect.acquireRelease(onServer(`create database ${name}`), () =>
      onServer(`drop database ${name} with (force)`).pipe(Effect.orDie),
    )
    const migrations = (yield* readMigrations).filter(
      (migration) => last === undefined || migration.name <= last,
    )
    yield* migrate(migrations).pipe(Effect.provideService(Database, owner))
    // Before the drop, every task of the database is folded and compared with
    // its rows: the thread gives the state again. Why only after all the
    // migrations: the fold reads columns that the latest ones add.
    if (last === undefined) {
      yield* Effect.addFinalizer(() =>
        driftOf(owner).pipe(
          Effect.flatMap((drift) =>
            drift.length === 0
              ? Effect.void
              : Effect.die(
                  new Error(
                    `the fold of the thread does not give the rows of a task:\n${drift.join('\n')}`,
                  ),
                ),
          ),
          Effect.ensuring(Effect.sync(() => forget(name))),
          Effect.orDie,
        ),
      )
    }
    return { name, owner, app } satisfies TestDatabaseService
  })

// Why: a change waits for the lock of its own task alone, so two changes can
// never wait for each other. A deadlock that the server reports (40P01) is
// therefore a fault of the engine. In a test it is a defect, so no test can
// expect it or pass over it.
const deadlockIsDefect = (database: Database['Service']) =>
  Database.of({
    query: (text, parameters) =>
      dieOnDeadlock(database.query(text, parameters)),
    transaction: (body) =>
      dieOnDeadlock(
        database.transaction((tx) =>
          body({
            query: (text, parameters) =>
              dieOnDeadlock(tx.query(text, parameters)),
          }),
        ),
      ),
  })

const dieOnDeadlock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    effect,
    (error) => error instanceof DatabaseError && error.code === '40P01',
    (error) => Effect.die(error),
  )

/** One test database for the tests of a block that `layer` opens. */
export class TestDatabase extends Context.Service<
  TestDatabase,
  TestDatabaseService
>()('@nigel/engine/test/TestDatabase') {
  static readonly layer = Layer.effect(TestDatabase, testDatabase)
}

/** Runs a statement as the owner role in the database `postgres`. */
export const onServer = (text: string, parameters?: ReadonlyArray<unknown>) =>
  Database.connect(inject('databaseOwnerAddress')).pipe(
    Effect.flatMap((server) => server.query(text, parameters)),
    Effect.scoped,
  )

function inDatabase(address: keyof ProvidedContext, name: string): string {
  const url = new URL(inject(address))
  url.pathname = `/${name}`
  return url.href
}
