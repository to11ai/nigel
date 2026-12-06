import { aroundAll, assert, describe, it, layer } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { inject } from 'vitest'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { onServer, TestDatabase, testDatabase } from '../helpers/database.ts'

// Asks the server, and not the helper.
const databaseExists = (name: string) =>
  onServer('select 1 from pg_database where datname = $1', [name]).pipe(
    Effect.map((rows) => rows.length === 1),
  )

describe('the database service', () => {
  it.effect('is provided by its layer', () =>
    Effect.gen(function* () {
      const database = yield* Database
      assert.deepStrictEqual(
        yield* database.query('select current_user as role'),
        [{ role: 'nigel_owner' }],
      )
    }).pipe(Effect.provide(Database.layer(inject('databaseOwnerAddress')))),
  )
})

describe('a test database', () => {
  it.effect('answers a statement', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const rows = yield* app.query('select 1 as one')
      assert.deepStrictEqual(rows, [{ one: 1 }])
    }),
  )

  it.effect('is separate from another test database', () =>
    Effect.gen(function* () {
      const a = yield* testDatabase
      const b = yield* testDatabase
      yield* a.owner.query('create table only_in_a (x int)')
      const rows = yield* b.owner.query(
        `select to_regclass('only_in_a') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )

  it.effect('has one connection for each role, both in the database', () =>
    Effect.gen(function* () {
      const { name, owner, app } = yield* testDatabase
      const who = 'select current_user as role, current_database() as database'
      assert.deepStrictEqual(yield* owner.query(who), [
        { role: 'nigel_owner', database: name },
      ])
      assert.deepStrictEqual(yield* app.query(who), [
        { role: 'nigel_app', database: name },
      ])
      assert.match(name, /^t_[0-9a-f]{12}$/)
    }),
  )

  it.effect('refuses to let the role of the control plane create a table', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const error = yield* Effect.flip(
        app.query('create table not_allowed (x int)'),
      )
      assert.instanceOf(error, DatabaseError)
      assert.strictEqual(error._tag, 'DatabaseError')
      // 42501 is insufficient_privilege.
      assert.strictEqual(error.code, '42501')
    }),
  )
})

// The two tests belong together: the second asks the server about the
// database that the first took.
describe('a test database that a test takes', () => {
  let name: string | undefined

  it.effect('is there while the test runs', () =>
    Effect.gen(function* () {
      name = (yield* testDatabase).name
      assert.isTrue(yield* databaseExists(name))
    }),
  )

  it.effect('is dropped when the test ends', () =>
    Effect.gen(function* () {
      assert.isDefined(name, 'this test needs the test before it')
      assert.isFalse(yield* databaseExists(name))
    }),
  )
})

describe('a transaction', () => {
  it.effect('that fails leaves nothing behind', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const error = yield* Effect.flip(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('create table left_behind (x int)')
            yield* tx.query('insert into left_behind values ($1)', [1])
            return yield* Effect.fail('the body fails' as const)
          }),
        ),
      )
      assert.strictEqual(error, 'the body fails')
      const rows = yield* owner.query(
        `select to_regclass('left_behind') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )

  it.effect('that succeeds commits', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const result = yield* owner.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.query('create table kept (x int)')
          yield* tx.query('insert into kept values ($1)', [1])
          return 'done'
        }),
      )
      assert.strictEqual(result, 'done')
      assert.deepStrictEqual(yield* owner.query('select x from kept'), [
        { x: 1 },
      ])
    }),
  )

  it.effect('that is interrupted leaves nothing behind', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const started = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('create table left_behind (x int)')
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
        ),
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      const rows = yield* owner.query(
        `select to_regclass('left_behind') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )
})

// A database that a hook of the file takes belongs to no test. It lives until
// the file ends.
let shared: string | undefined

aroundAll(async (runFile) => {
  await runFile()
  // Every hook of the file has run here, also the one that drops it.
  if (shared === undefined) return
  assert.isFalse(
    await Effect.runPromise(databaseExists(shared)),
    'the database that the hook took is still there',
  )
})

layer(TestDatabase.layer)((it) => {
  it.effect('a database that a hook takes is there in a test', () =>
    Effect.gen(function* () {
      shared = (yield* TestDatabase).name
      assert.isTrue(yield* databaseExists(shared))
    }),
  )

  it.effect('a database that a hook takes outlives the test before', () =>
    Effect.gen(function* () {
      const { name, app } = yield* TestDatabase
      assert.strictEqual(name, shared)
      assert.isTrue(yield* databaseExists(name))
      assert.deepStrictEqual(yield* app.query('select 1 as one'), [{ one: 1 }])
    }),
  )
})
