// Migrations. Each file in `migrations/` is applied once, in the order of the
// names, each in a transaction of its own, with the owner role. The table of
// applied migrations holds the SHA-256 of each file, and an applied file that
// has changed is refused. The rule and its "Why" are in "The database in 0.1"
// in docs/design/implementation.md.

import { readdir, readFile } from 'node:fs/promises'
import { Effect, Schema } from 'effect'
import { Database, type DatabaseError } from './database.ts'
import { sha256 } from './hash.ts'

/** A migration file: its name and its text. */
export interface Migration {
  readonly name: string
  readonly text: string
}

/** A migration that was applied has changed since. Nothing is applied. */
export class MigrationChangedError extends Schema.TaggedError<MigrationChangedError>()(
  'MigrationChangedError',
  {
    file: Schema.String,
    message: Schema.String,
  },
) {}

const folder = new URL('./migrations/', import.meta.url)

/**
 * The migration files that ship with the engine, in the order of the names.
 * A folder that cannot be read is a fault of the install, and so a defect.
 */
export const readMigrations: Effect.Effect<ReadonlyArray<Migration>> =
  Effect.promise(async () => {
    const names = (await readdir(folder))
      .filter((name) => name.endsWith('.sql'))
      .sort(byName)
    return Promise.all(
      names.map(async (name) => ({
        name,
        text: await readFile(new URL(name, folder), 'utf8'),
      })),
    )
  })

/**
 * Applies each migration that was not applied before, in the order of the
 * names, each in a transaction of its own, on the connection of the
 * `Database` service, which logs in as the owner role. Gives the names of
 * the files that it applied. It first compares every applied file with its
 * recorded SHA-256, so an applied file that has changed fails the run before
 * anything is applied.
 */
export const migrate = Effect.fnUntraced(function* (
  migrations: ReadonlyArray<Migration>,
): Effect.fn.Return<
  ReadonlyArray<string>,
  MigrationChangedError | DatabaseError,
  Database
> {
  const database = yield* Database
  const ordered = [...migrations].sort((a, b) => byName(a.name, b.name))
  const applied = yield* appliedMigrations(database)
  for (const migration of ordered) {
    const recorded = applied.get(migration.name)
    if (recorded !== undefined && recorded !== sha256(migration.text)) {
      return yield* new MigrationChangedError({
        file: migration.name,
        message: `the migration ${migration.name} was changed after it was applied`,
      })
    }
  }
  const done: string[] = []
  for (const migration of ordered) {
    if (applied.has(migration.name)) continue
    yield* database.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.query(migration.text)
        yield* tx.query(
          'insert into migrations (name, sha256) values ($1, $2)',
          [migration.name, sha256(migration.text)],
        )
      }),
    )
    done.push(migration.name)
  }
  return done
})

// The name of each applied file and its SHA-256. A database without the
// table has applied none: the first file creates it.
const appliedMigrations = Effect.fnUntraced(function* (
  database: Database['Service'],
) {
  const [table] = yield* database.query(
    `select to_regclass('migrations') is not null as found`,
  )
  if (table?.found !== true) return new Map<string, string>()
  const rows = yield* database.query('select name, sha256 from migrations')
  return new Map(rows.map((row) => [String(row.name), String(row.sha256)]))
})

// The order of the names by UTF-16 code unit, which no locale changes.
function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
