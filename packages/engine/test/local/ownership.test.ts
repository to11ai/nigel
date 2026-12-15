import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type Folder, withFolder } from '../../src/local/folder.ts'
import { startDatabase, startPostgres } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { insertProject } from '../helpers/store.ts'

async function deployment(test: (folder: Folder) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-ownership-'))
  try {
    await withFolder(dir, async (folder) => {
      await folder.begin()
      await test(folder)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const tryStart = (folder: Folder) =>
  startDatabase(folder).then((db) => db.stop())

const query = (url: string, sql: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Database.connect(url)).query(sql)
    }).pipe(Effect.scoped),
  )

it('serves migrated tables as the application with only its dedicated lock session left open', async () => {
  await deployment(async (folder) => {
    const db = await startDatabase(folder)
    try {
      assert.deepStrictEqual(
        await query(
          db.appUrl,
          `select current_user as role, (select count(*)::int from tasks) as tasks,
        (select count(*)::int from pg_stat_activity where datname = current_database() and usename = 'nigel_owner') as owners,
        (select count(*)::int from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid()) as locks`,
        ),
        [{ role: 'nigel_app', tasks: 0, owners: 0, locks: 1 }],
      )
    } finally {
      await db.stop()
    }
    assert.equal(await db.ownership, 'released')
  })
}, 20000)

it('keeps committed migrations and reports every unreadable task before retry', async () => {
  await deployment(async (folder) => {
    const file = join(folder.path, 'pg', 'postmaster.pid')
    const before = await startPostgres(folder)
    try {
      await query(before.ownerUrl, 'create table projects (conflict int)')
    } finally {
      await before.stop()
    }
    await expect(tryStart(folder)).rejects.toThrow('migration')
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const repair = await startPostgres(folder)
    try {
      assert.deepStrictEqual(
        await query(repair.ownerUrl, 'select name from migrations'),
        [{ name: '0001_migrations.sql' }],
      )
      await query(repair.ownerUrl, 'drop table projects')
    } finally {
      await repair.stop()
    }
    const db = await startDatabase(folder)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const app = yield* Database.connect(db.appUrl)
          const project = yield* insertProject(app)
          yield* app.query(
            `insert into tasks (id, project, number, definition_version, title, inputs, state, created_at, updated_at)
          select 'task-' || n, $1, n, 1, 'title', '{}', 'open', 'epoch', 'epoch' from generate_series(1,2) n`,
            [project],
          )
        }).pipe(Effect.scoped),
      )
    } finally {
      await db.stop()
    }
    for (const version of ['v2', 'v1']) {
      const pg = await startPostgres(folder)
      try {
        await query(
          pg.ownerUrl,
          `update definitions set schema_version = '${version}'`,
        )
      } finally {
        await pg.stop()
      }
      if (version === 'v2') {
        await expect(tryStart(folder)).rejects.toThrow(
          /task-1.*schema_version.*v2.*task-2.*schema_version.*v2/u,
        )
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    }
    const restarted = await startDatabase(folder)
    try {
      assert.deepStrictEqual(
        await query(
          restarted.appUrl,
          `select id from tasks where state = 'open' order by id`,
        ),
        [{ id: 'task-1' }, { id: 'task-2' }],
      )
    } finally {
      await restarted.stop()
    }
  })
}, 20000)

it('stops PostgreSQL when the ownership session drops during a blocked migration read', async () => {
  await deployment(async (folder) => {
    const file = join(folder.path, 'pg', 'postmaster.pid')
    const pg = await startPostgres(folder)
    try {
      await query(
        pg.ownerUrl,
        `create view migrations as
        select 'paused' as name, '' as sha256 from pg_sleep(10)`,
      )
    } finally {
      await pg.stop()
    }
    const starting = tryStart(folder).then(
      () => 'started',
      (error: Error) => error.message,
    )
    try {
      await expect
        .poll(
          async () => {
            const address = new URL(pg.ownerUrl)
            const port = (await readFile(file, 'utf8')).split('\n')[3]
            if (!port) return []
            address.port = port
            return query(
              address.href,
              `select pg_terminate_backend(pid) as dropped from pg_locks
          where locktype = 'advisory' and granted and exists (
            select 1 from pg_stat_activity where wait_event = 'PgSleep'
          )`,
            )
          },
          { timeout: 5000 },
        )
        .toEqual([{ dropped: true }])
      await expect
        .poll(
          async () =>
            readFile(file).then(
              () => 'running',
              (error) => error.code,
            ),
          { timeout: 3000 },
        )
        .toBe('ENOENT')
      assert.equal(await starting, 'Lost PostgreSQL ownership during startup')
    } finally {
      await starting
    }
  })
}, 20000)

it('refuses a live owner, reports loss and replaces only a proven abandoned server', async () => {
  await deployment(async (folder) => {
    const db = await startDatabase(folder)
    const file = join(folder.path, 'pg', 'postmaster.pid')
    try {
      const original = await readFile(file, 'utf8')
      await expect(tryStart(folder)).rejects.toThrow('Another control plane')
      await query(
        db.appUrl,
        `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory'`,
      )
      assert.equal(await db.ownership, 'lost')
      try {
        const fields = original.split('\n')
        fields[2] = '1'
        await writeFile(file, fields.join('\n'))
        await expect(tryStart(folder)).rejects.toThrow('ownership')
        await writeFile(file, original.replace(/^\d+/u, String(process.pid)))
        await expect(tryStart(folder)).rejects.toThrow('ownership')
        await query(db.appUrl, 'select 1')
      } finally {
        await writeFile(file, original)
      }
      const replacement = await startDatabase(folder)
      try {
        assert.notEqual(
          (await readFile(file, 'utf8')).split('\n')[0],
          original.split('\n')[0],
        )
        if (replacement.appUrl !== db.appUrl)
          await expect(query(db.appUrl, 'select 1')).rejects.toThrow()
        await query(replacement.appUrl, 'select 1')
      } finally {
        await replacement.stop()
      }
    } finally {
      await db.stop()
    }
  })
}, 20000)

it('waits for a slow shutdown checkpoint before starting the replacement', async () => {
  await deployment(async (folder) => {
    const pg = await startPostgres(folder)
    try {
      const [worker] = await query(
        pg.ownerUrl,
        `select pid from pg_stat_activity where backend_type = 'checkpointer'`,
      )
      const pid = Number(worker?.pid)
      assert.isTrue(Number.isInteger(pid) && pid > 1)
      process.kill(pid, 'SIGSTOP')
      const resume = wait(6500).then(() => process.kill(pid, 'SIGCONT'))
      try {
        await tryStart(folder)
      } finally {
        await resume
      }
    } finally {
      await pg.stop()
    }
  })
}, 20000)

it('leaves an unrelated server alone when its process record is copied', async () => {
  await deployment(async (folder) => {
    const pg = await startPostgres(folder)
    const file = join(folder.path, 'pg', 'postmaster.pid')
    try {
      await deployment(async (other) => {
        const local = await startPostgres(other)
        await local.stop()
        await writeFile(
          join(other.path, 'pg', 'postmaster.pid'),
          await readFile(file),
        )
        await expect(tryStart(other)).rejects.toThrow('ownership')
        await query(pg.appUrl, 'select 1')
      })
    } finally {
      await pg.stop()
    }
  })
}, 20000)
