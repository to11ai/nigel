import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import timers from 'node:timers/promises'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import { vi } from 'vitest'
import { type Folder, withFolder } from '../../src/local/folder.ts'
import { startDatabase, startPostgres } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import * as migrations from '../../src/store/migrate.ts'
import { blockedOnLock } from '../helpers/database.ts'
import { insertProject } from '../helpers/store.ts'
import { holdLock } from './startup.ts'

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
})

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
})

it('stops PostgreSQL when the ownership session drops during a blocked migration read', async ({
  signal,
}) => {
  await deployment(async (folder) => {
    const file = join(folder.path, 'pg', 'postmaster.pid')
    const migrate = migrations.migrate
    await using holders = new AsyncDisposableStack()
    using layer = vi.spyOn(Database, 'layer')
    using _migration = vi
      .spyOn(migrations, 'migrate')
      .mockImplementationOnce((files) =>
        Effect.gen(function* () {
          const db = yield* Database
          yield* db.query('create table migrations (name text, sha256 text)')
          const [address = ''] = layer.mock.calls[0] ?? []
          holders.use(
            yield* Effect.promise(() =>
              holdLock(
                address,
                'lock table migrations in access exclusive mode',
                signal,
              ),
            ),
          )
          const [applied] = yield* Effect.all(
            [
              migrate(files),
              Effect.andThen(
                blockedOnLock(db),
                db.query(
                  `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted`,
                ),
              ),
            ],
            { concurrency: 2 },
          )
          return applied
        }),
      )
    await expect(tryStart(folder)).rejects.toThrow(
      'Lost PostgreSQL ownership during startup. Restart nigel.',
    )
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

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
})

it('starts and recovers a managed server in a non-ASCII folder', async () => {
  await deployment(async (folder) => {
    const pg = await startPostgres(folder)
    try {
      await tryStart(folder)
    } finally {
      await pg.stop()
    }
  }, 'nigel-東京 café-')
})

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
})

it.each(['managed', 'legacy'])(
  'checks separate startup seconds for a %s server',
  async (kind) => {
    await deployment(async (folder) => {
      if (kind === 'legacy') await (await startPostgres(folder)).stop()
      const file = join(folder.path, 'pg', 'postmaster.pid')
      // Why offset the SQL sample: PostgreSQL can write the PID seconds before
      // it samples the SQL start. Keep the real lock, launch record and process.
      const claim = Database.claim
      using _claim = vi
        .spyOn(Database, 'claim')
        .mockImplementation(async (address) => {
          const lock = await claim(address)
          if (lock) lock.started = String(Number(lock.started) + 2)
          return lock
        })
      // The private test server uses the same unmarked command as older releases.
      const pg = await startPostgres(kind === 'legacy' ? folder.path : folder)
      try {
        const original = await readFile(file, 'utf8')
        const fields = original.split('\n')
        if (kind === 'legacy') {
          await expect(tryStart(folder)).rejects.toThrow('ownership')
          await query(pg.appUrl, 'select 1')
          return
        }
        // A forged PID start would pass the legacy equality check.
        const saved = JSON.parse(
          await readFile(join(folder.path, 'pg', 'nigel-launch.json'), 'utf8'),
        )
        fields[2] = saved.sqlStart.split('.')[0]
        assert.notEqual(fields[2], saved.pidStart)
        try {
          await writeFile(file, fields.join('\n'))
          await expect(tryStart(folder)).rejects.toThrow('ownership')
          await query(pg.appUrl, 'select 1')
        } finally {
          await writeFile(file, original)
        }
        await (await startPostgres(folder)).stop()
      } finally {
        await pg.stop()
      }
    })
  },
)

it('waits for a slow shutdown checkpoint before starting the replacement', async ({
  signal,
}) => {
  await deployment(async (folder) => {
    const pg = await startPostgres(folder)
    try {
      const [worker] = await query(
        pg.ownerUrl,
        `select pid from pg_stat_activity where backend_type = 'checkpointer'`,
      )
      const pid = Number(worker?.pid)
      assert.isTrue(Number.isInteger(pid) && pid > 1)
      // Why every deadline runs on virtual time: recovery must outlast a long
      // checkpoint, whether a limit counts rechecks, reads a clock or sets a timer.
      const rechecked = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      vi.useFakeTimers({
        toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
      })
      let elapsed = 0
      const deadlines: { at: number; controller: AbortController }[] = []
      using _deadlines = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => {
          const controller = new AbortController()
          deadlines.push({ at: elapsed + ms, controller })
          return controller.signal
        })
      const delays = vi
        .spyOn(timers, 'setTimeout')
        .mockImplementation(async (ms = 1, _value, options) => {
          if (elapsed >= 6500) {
            rechecked.resolve()
            await resume.promise
          } else {
            vi.advanceTimersByTime(ms)
            elapsed += ms
          }
          for (const { at, controller } of deadlines)
            if (elapsed >= at) controller.abort()
          options?.signal?.throwIfAborted()
        })
      syncBuiltinESMExports()
      using start = vi.spyOn(EmbeddedPostgres.prototype, 'start')
      const cancel = () => rechecked.reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        process.kill(pid, 'SIGSTOP')
        const replacing = tryStart(folder)
        try {
          await Promise.race([rechecked.promise, replacing])
          expect(start).not.toHaveBeenCalled()
          await stat(join(folder.path, 'pg', 'postmaster.pid'))
        } finally {
          process.kill(pid, 'SIGCONT')
          vi.useRealTimers()
          resume.resolve()
          await replacing
        }
        expect(start).toHaveBeenCalledOnce()
      } finally {
        signal.removeEventListener('abort', cancel)
        delays.mockRestore()
        syncBuiltinESMExports()
        vi.useRealTimers()
      }
    } finally {
      await pg.stop()
    }
  })
})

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
})
