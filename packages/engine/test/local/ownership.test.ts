import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import {
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { type Folder, withFolder } from '../../src/local/folder.ts'
import { startDatabase, startPostgres } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { insertProject } from '../helpers/store.ts'

async function deployment(
  test: (folder: Folder) => Promise<void>,
  prefix = 'nigel-ownership-',
) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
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
      assert.equal(
        await starting,
        'Lost PostgreSQL ownership during startup. Restart nigel.',
      )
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

it('starts and recovers a managed server in a non-ASCII folder', async () => {
  await deployment(async (folder) => {
    const pg = await startPostgres(folder)
    try {
      await tryStart(folder)
    } finally {
      await pg.stop()
    }
  }, 'nigel-東京 café-')
}, 20000)

it('leaves a marked server running without exact proof of this launch', async () => {
  await deployment(async (folder) => {
    const file = join(folder.path, 'pg', 'nigel-launch.json')
    const first = await startPostgres(folder)
    await first.stop()
    const stale = await readFile(file, 'utf8')
    const pg = await startPostgres(folder)
    try {
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      const saved = JSON.parse(await readFile(file, 'utf8'))
      const [row] = await query(
        pg.ownerUrl,
        `select current_setting('nigel.launch_id') as launch,
                extract(epoch from pg_postmaster_start_time())::text as started`,
      )
      assert.equal(saved.launch, row?.launch)
      assert.notEqual(saved.launch, JSON.parse(stale).launch)
      assert.equal(saved.sqlStart, row?.started)
      await rm(file)
      for (const proof of [
        undefined,
        '{',
        stale,
        JSON.stringify({ ...saved, sqlStart: `${saved.sqlStart}1` }),
      ]) {
        if (proof !== undefined) await writeFile(file, proof, { mode: 0o600 })
        await expect(tryStart(folder)).rejects.toThrow('nigel-launch.json')
        await query(pg.appUrl, 'select 1')
      }
    } finally {
      await pg.stop()
    }
  })
}, 20000)

it.each(['managed', 'legacy'])(
  'checks separate startup seconds for a %s server',
  async (kind) => {
    await deployment(async (folder) => {
      await (await startPostgres(folder)).stop()
      // PostgreSQL reads pg_ident.conf after writing the PID start and before
      // sampling the SQL start. Hold that read across two second boundaries.
      const ident = join(folder.path, 'pg', 'pg_ident.conf')
      const file = join(folder.path, 'pg', 'postmaster.pid')
      await rename(ident, `${ident}.saved`)
      execFileSync('mkfifo', [ident])
      // Open both ends before startup so even a failed wait can release the read.
      const gate = await open(ident, constants.O_RDWR | constants.O_NONBLOCK)
      // The private test server uses the same unmarked command as older releases.
      const starting = startPostgres(kind === 'legacy' ? folder.path : folder)
      try {
        try {
          await Promise.race([
            starting,
            vi.waitFor(() => readFile(file), { timeout: 5000 }),
          ])
          await wait(2100)
        } finally {
          await rename(`${ident}.saved`, ident).finally(() => gate.close())
        }
        const pg = await starting
        const original = await readFile(file, 'utf8')
        const fields = original.split('\n')
        const [row] = await query(
          pg.ownerUrl,
          'select floor(extract(epoch from pg_postmaster_start_time()))::text as started',
        )
        assert.isAtLeast(Number(row?.started) - Number(fields[2]), 2)
        if (kind === 'legacy') {
          await expect(tryStart(folder)).rejects.toThrow('ownership')
          await query(pg.appUrl, 'select 1')
          return
        }
        // A forged PID start would pass the legacy equality check.
        fields[2] = String(row?.started)
        try {
          await writeFile(file, fields.join('\n'))
          await expect(tryStart(folder)).rejects.toThrow('ownership')
          await query(pg.appUrl, 'select 1')
        } finally {
          await writeFile(file, original)
        }
        await (await startPostgres(folder)).stop()
      } finally {
        await (await starting).stop()
      }
    })
  },
  20000,
)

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
