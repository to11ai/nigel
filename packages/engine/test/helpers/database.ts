import { randomBytes } from 'node:crypto'
import { Context, Effect, Layer } from 'effect'
import { inject, type ProvidedContext } from 'vitest'
import { Database } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'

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
export const testDatabase = Effect.gen(function* () {
  // The name is hex behind a fixed prefix, so it needs no quoting.
  const name = `t_${randomBytes(6).toString('hex')}`
  // Why the connections come before the database: the scope closes in the
  // reverse order, so the forced drop runs first and ends a statement that
  // still hangs, which closing the connections would wait for. The
  // connections open only with their first statement.
  const owner = yield* Database.connect(
    inDatabase('databaseOwnerAddress', name),
  )
  const app = yield* Database.connect(inDatabase('databaseAppAddress', name))
  yield* Effect.acquireRelease(onServer(`create database ${name}`), () =>
    onServer(`drop database ${name} with (force)`).pipe(Effect.orDie),
  )
  yield* migrate(yield* readMigrations).pipe(
    Effect.provideService(Database, owner),
  )
  return { name, owner, app } satisfies TestDatabaseService
})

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
