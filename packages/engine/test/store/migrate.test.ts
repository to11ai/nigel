import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, type Scope } from 'effect'
import { Database, DatabaseError } from '../../src/store/database.ts'
import {
  type Migration,
  MigrationChangedError,
  migrate,
  readMigrations,
} from '../../src/store/migrate.ts'
import { engineRoot } from '../guards/source.ts'
import { blockedOnLock, testDatabase } from '../helpers/database.ts'

// The names sort after the files that ship, so a test never meets one of
// them in its list.
const first: Migration = {
  name: '9001_first.sql',
  text: 'create table log (n int);\ninsert into log values (1);\n',
}
const second: Migration = {
  name: '9002_second.sql',
  text: 'insert into log values (2);\n',
}

// Each migration runs with the owner connection of a test database.
const asOwner = <A, E>(effect: Effect.Effect<A, E, Database | Scope.Scope>) =>
  Effect.flatMap(testDatabase, ({ owner }) =>
    Effect.provideService(effect, Database, owner),
  )

const tableExists = (name: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [row] = yield* database.query('select to_regclass($1) as found', [
      name,
    ])
    return row?.found !== null
  })

describe('migrations', () => {
  it.effect('apply each file once, in the order of the names', () =>
    asOwner(
      Effect.gen(function* () {
        const database = yield* Database
        // The second file needs the table of the first.
        assert.deepStrictEqual(yield* migrate([second, first]), [
          first.name,
          second.name,
        ])
        assert.deepStrictEqual(yield* migrate([second, first]), [])
        assert.deepStrictEqual(
          yield* database.query('select n from log order by n'),
          [{ n: 1 }, { n: 2 }],
        )
      }),
    ),
  )

  it.effect(
    'apply a file that comes later without the earlier ones again',
    () =>
      asOwner(
        Effect.gen(function* () {
          const database = yield* Database
          assert.deepStrictEqual(yield* migrate([first]), [first.name])
          assert.deepStrictEqual(yield* migrate([first, second]), [second.name])
          assert.deepStrictEqual(
            yield* database.query('select n from log order by n'),
            [{ n: 1 }, { n: 2 }],
          )
        }),
      ),
  )

  it.effect('apply each file once when two runs come at the same moment', () =>
    asOwner(
      Effect.gen(function* () {
        const database = yield* Database
        const held = yield* Deferred.make<void>()
        const holder = yield* Effect.forkScoped(
          database.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.query('select pg_advisory_xact_lock(42)')
              yield* Deferred.succeed(held, undefined)
              return yield* Effect.never
            }),
          ),
        )
        yield* Deferred.await(held)
        const slow = {
          ...first,
          text: `${first.text}select pg_advisory_xact_lock(42);`,
        }
        const both = yield* Effect.forkChild(
          Effect.all([migrate([slow, second]), migrate([slow, second])], {
            concurrency: 2,
          }),
        )
        yield* blockedOnLock(database, 2)
        yield* Fiber.interrupt(holder)
        const applied = yield* Fiber.join(both)
        assert.deepStrictEqual(applied.flat().sort(), [first.name, second.name])
        assert.deepStrictEqual(
          yield* database.query('select n from log order by n'),
          [{ n: 1 }, { n: 2 }],
        )
      }),
    ),
  )

  it.effect('apply each file in a transaction of its own', () =>
    asOwner(
      Effect.gen(function* () {
        const failing: Migration = {
          name: '9002_second.sql',
          text: 'create table half (x int);\nselect 1 / 0;\n',
        }
        const error = yield* Effect.flip(migrate([first, failing]))
        assert.instanceOf(error, DatabaseError)
        // 22012 is division_by_zero.
        assert.strictEqual(error.code, '22012')
        assert.isTrue(yield* tableExists('log'))
        assert.isFalse(yield* tableExists('half'))
        // A file that was not applied can still change.
        assert.deepStrictEqual(yield* migrate([first, second]), [second.name])
      }),
    ),
  )

  it.effect('run with the owner role', () =>
    asOwner(
      Effect.gen(function* () {
        const database = yield* Database
        yield* migrate([first])
        assert.deepStrictEqual(
          yield* database.query(
            `select tableowner from pg_tables where tablename = 'log'`,
          ),
          [{ tableowner: 'nigel_owner' }],
        )
      }),
    ),
  )

  it.effect('record the SHA-256 of each file', () =>
    asOwner(
      Effect.gen(function* () {
        const database = yield* Database
        yield* migrate([first, second])
        // Worked out with sha256sum from the two texts.
        assert.deepStrictEqual(
          yield* database.query(
            `select name, sha256 from migrations
              where name like '9%' order by name`,
          ),
          [
            {
              name: first.name,
              sha256:
                '6f0da06fb7315368af160d9364b3b6eda0effa7a0a2812ec1c8ac353b53f7725',
            },
            {
              name: second.name,
              sha256:
                '9e4e70d7c802c5931c2a5dd99a48d573f9eaec80e10503c8f964af741cc9cf61',
            },
          ],
        )
      }),
    ),
  )

  it.effect('refuse an applied file that has changed, by its name', () =>
    asOwner(
      Effect.gen(function* () {
        yield* migrate([first])
        const changed = { ...first, text: `${first.text}-- changed\n` }
        const error = yield* Effect.flip(migrate([changed, second]))
        assert.instanceOf(error, MigrationChangedError)
        assert.strictEqual(error._tag, 'MigrationChangedError')
        assert.strictEqual(error.file, first.name)
        // Nothing further is applied.
        const database = yield* Database
        assert.deepStrictEqual(yield* database.query('select n from log'), [
          { n: 1 },
        ])
      }),
    ),
  )

  it.effect('apply nothing when a later applied file has changed', () =>
    asOwner(
      Effect.gen(function* () {
        yield* migrate([first, second])
        const between: Migration = {
          name: '9001_between.sql',
          text: 'create table between_them (x int);\n',
        }
        const changed = { ...second, text: `${second.text}-- changed\n` }
        const error = yield* Effect.flip(migrate([first, between, changed]))
        assert.instanceOf(error, MigrationChangedError)
        assert.strictEqual(error.file, second.name)
        assert.isFalse(yield* tableExists('between_them'))
      }),
    ),
  )
})

describe('the migrations that ship', () => {
  it.effect(
    'are the SQL files of their folder, in the order of the names',
    () =>
      Effect.gen(function* () {
        const names = readdirSync(join(engineRoot, 'src/store/migrations'))
          .filter((name) => name.endsWith('.sql'))
          .sort()
        assert.isNotEmpty(names)
        const migrations = yield* readMigrations
        assert.deepStrictEqual(
          migrations.map((migration) => migration.name),
          names,
        )
      }),
  )

  it.effect(
    'have run on a test database, and a second run changes nothing',
    () =>
      asOwner(
        Effect.gen(function* () {
          const database = yield* Database
          const migrations = yield* readMigrations
          assert.deepStrictEqual(
            yield* database.query('select name from migrations order by name'),
            migrations.map((migration) => ({ name: migration.name })),
          )
          assert.deepStrictEqual(yield* migrate(migrations), [])
        }),
      ),
  )
})
