import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Effect } from 'effect'
import { withFolder } from '../../src/local/folder.ts'
import { startPostgres } from '../../src/local/postgres.ts'
import {
  Database,
  type Row,
  type Statements,
} from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { testDatabase } from './database.ts'
import { fixtures } from './fixtures.ts'

const root = join(fixtures, 'threads')

export interface StoredThread {
  release: string
  name: string
  migrations: string[]
  tables: { name: string; rows: readonly Row[] }[]
}

const catalog = Effect.fnUntraced(function* (tx: Statements) {
  const migrations = yield* tx.query(
    'select name from migrations order by name',
  )
  const tables = yield* tx.query(
    `select relname, format('public.%I', relname) as quoted from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r'
        and relname <> 'migrations' order by oid`,
  )
  return {
    migrations: migrations.map((row) => String(row.name)),
    tables: new Map(
      tables.map((row) => [String(row.relname), String(row.quoted)]),
    ),
  }
})

export const storeThread = Effect.fnUntraced(function* (
  owner: Database['Service'],
  release: string,
  name: string,
  dir = root,
) {
  const thread = yield* owner.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.query(
        'set transaction isolation level repeatable read, read only',
      )
      const schema = yield* catalog(tx)
      const tables: StoredThread['tables'] = []
      for (const [name, quoted] of schema.tables) {
        const [result] = yield* tx.query(
          `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]') as rows from ${quoted} t`,
        )
        tables.push({ name, rows: result?.rows as Row[] })
      }
      return { release, name, migrations: schema.migrations, tables }
    }),
  )
  return yield* Effect.promise(async () => {
    const path = join(dir, release, `${name}.json`)
    await mkdir(join(dir, release), { recursive: true })
    await writeFile(path, `${JSON.stringify(thread, null, 2)}\n`, {
      flag: 'wx',
    })
    return path
  })
})

export const storeMissing = Effect.fnUntraced(function* (
  owner: Database['Service'],
  release: string,
  name: string,
  dir = root,
) {
  if (
    process.env.NIGEL_STORE_THREADS === '1' &&
    !existsSync(join(dir, release, `${name}.json`))
  ) {
    yield* storeThread(owner, release, name, dir)
  }
})

export async function storedThreads(dir = root): Promise<StoredThread[]> {
  const files = await readdir(dir, { recursive: true })
  return Promise.all(
    files
      .filter((path) => path.endsWith('.json'))
      .sort()
      .map(async (path) => {
        const thread: StoredThread = JSON.parse(
          await readFile(join(dir, path), 'utf8'),
        )
        if (path !== join(thread.release, `${thread.name}.json`))
          throw new Error(`Wrong thread at ${path}`)
        return thread
      }),
  )
}

// Both callers create the database. A fixture cannot choose the target.
const restore = (owner: Database['Service'], thread: StoredThread) =>
  owner.transaction((tx) =>
    Effect.gen(function* () {
      const schema = yield* catalog(tx)
      const id = `${thread.release}/${thread.name}`
      if (!isDeepStrictEqual(schema.migrations, thread.migrations)) {
        throw new Error(
          `The stored thread ${id} has different migrations. Until 0.1 is released, delete the file and write it anew: NIGEL_STORE_THREADS=1 pnpm --filter @nigel/engine exec vitest run test/e2e/nigel-builds-nigel.test.ts`,
        )
      }
      // Use only identifiers quoted by PostgreSQL, never text from a fixture.
      const remaining = new Map(schema.tables)
      const inserts = thread.tables.map(({ name, rows }) => {
        const quoted = remaining.get(name)
        if (!quoted)
          throw new Error(
            `Unexpected or repeated entry in ${id} tables: ${name}`,
          )
        remaining.delete(name)
        return { quoted, rows }
      })
      if (remaining.size)
        throw new Error(`Missing tables in ${id}: ${[...remaining.keys()]}`)
      yield* tx.query(`truncate ${[...schema.tables.values()].join(', ')}`)
      for (const { quoted, rows } of inserts) {
        yield* tx.query(
          `insert into ${quoted} select * from jsonb_populate_recordset(null::${quoted}, $1)`,
          [JSON.stringify(rows)],
        )
      }
      return (yield* tx.query('select id from tasks order by id')).map((row) =>
        String(row.id),
      )
    }),
  )

export const loadThread = Effect.fnUntraced(function* (thread: StoredThread) {
  const database = yield* testDatabase
  const tasks = yield* restore(database.owner, thread)
  return { ...database, tasks }
})

/** Why a local deployment: `nigel up` refuses an external database URL. */
export function loadLocalThread<A, E>(
  dir: string,
  thread: StoredThread,
  prepare: (
    owner: Statements,
    app: Statements,
    tasks: string[],
  ) => Effect.Effect<A, E>,
) {
  return withFolder(dir, async (folder) => {
    await folder.begin()
    const pg = await startPostgres(folder)
    try {
      return await Effect.runPromise(
        Effect.gen(function* () {
          const owner = yield* Database.connect(pg.ownerUrl)
          yield* migrate(yield* readMigrations).pipe(
            Effect.provideService(Database, owner),
          )
          const tasks = yield* restore(owner, thread)
          return yield* prepare(
            owner,
            yield* Database.connect(pg.appUrl),
            tasks,
          )
        }).pipe(Effect.scoped),
      )
    } finally {
      await pg.stop()
    }
  })
}
