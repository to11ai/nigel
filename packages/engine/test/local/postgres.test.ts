import { rejects } from 'node:assert/strict'
import { once } from 'node:events'
import {
  chmod,
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import { vi } from 'vitest'
import { withFolder } from '../../src/local/folder.ts'
import { freePort, startPostgres } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { currentTiming, type Timing } from '../helpers/timing.ts'
import { observeStartup } from './startup.ts'

it('starts once when another listener takes a candidate port during initdb', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'nigel-local-'))
  await using competitor = new Server()
  const candidate = await freePort()
  const listen = Server.prototype.listen
  using _probe = vi
    .spyOn(Server.prototype, 'listen')
    .mockImplementation(function (this: Server, ...args: unknown[]) {
      if (!competitor.listening && args[0] === 0 && args[1] === '127.0.0.1')
        args[0] = candidate
      return Reflect.apply(listen, this, args)
    })
  const initialise = EmbeddedPostgres.prototype.initialise
  using _init = vi
    .spyOn(EmbeddedPostgres.prototype, 'initialise')
    .mockImplementationOnce(async function (this: EmbeddedPostgres) {
      competitor.listen(candidate, '127.0.0.1')
      await once(competitor, 'listening')
      await initialise.call(this)
    })
  using start = vi.spyOn(EmbeddedPostgres.prototype, 'start')
  const pg = await startPostgres(dir.path)
  try {
    expect(competitor.listening).toBe(true)
    expect(pg.port).not.toBe(candidate)
    expect(start).toHaveBeenCalledTimes(1)
  } finally {
    await pg.stop()
  }
}, 20000)

it('keeps initdb stderr out of the test error and timings', async () => {
  using _startup = observeStartup()
  const timing: Timing = { spans: [], omitted: 0 }
  const dir = await mkdtemp(join(tmpdir(), 'nigel-private-'))
  try {
    const pg = new EmbeddedPostgres({
      databaseDir: dir,
      initdbFlags: ['--private-probe'],
      autoRehydrateSymlinks: true,
      onLog: () => {},
    })
    await currentTiming.run(timing, async () => {
      await rejects(pg.initialise(), (error: Error) => {
        assert.equal(error.message, 'PostgreSQL initdb failed.')
        assert.isUndefined(error.cause)
        return true
      })
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  assert.deepEqual(timing.postgres, { phase: 'initdb', reason: 'unknown' })
})

it('keeps the first server startup failure after cleanup without the server text', async () => {
  using _startup = observeStartup()
  const timing: Timing = { spans: [], omitted: 0 }
  await currentTiming.run(timing, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nigel-private-'))
    try {
      const pg = await startPostgres(dir)
      await pg.stop()
      assert.isUndefined(timing.postgres)
      const cluster = join(dir, 'pg')
      const config = join(cluster, 'postgresql.conf')
      const original = await readFile(config)
      await writeFile(config, `private_setting = '${'private'.repeat(1000)}'`)
      await expect(startPostgres(dir)).rejects.toMatchObject({
        message: 'PostgreSQL did not start.',
        cause: undefined,
      })
      await writeFile(config, original)
      await chmod(cluster, 0o755)
      const other: Timing = { spans: [], omitted: 0 }
      await currentTiming.run(other, async () => {
        await expect(startPostgres(dir)).rejects.toThrow(
          'PostgreSQL did not start.',
        )
      })
      assert.deepEqual(other.postgres, {
        phase: 'start',
        reason: 'permissions',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  assert.deepEqual(timing.postgres, { phase: 'start', reason: 'configuration' })
}, 20000)

it('resumes unpublished credentials and initdb without adopting partial files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  const file = join(dir, 'db.json')
  try {
    await withFolder(dir, async (folder) => {
      await expect(
        startPostgres(folder).then((pg) => pg.stop()),
      ).rejects.toThrow('initialization')
      await folder.begin()
      await writeFile(join(dir, '.db-new'), '{')
    })
    const mask = process.umask()
    const initialize = EmbeddedPostgres.prototype.initialise
    using _interrupted = vi
      .spyOn(EmbeddedPostgres.prototype, 'initialise')
      .mockImplementationOnce(async function (this: EmbeddedPostgres) {
        assert.equal(process.umask() & 0o077, 0o077)
        await initialize.call(this)
        throw new Error('interrupted after initdb')
      })
    await expect(withFolder(dir, startPostgres)).rejects.toThrow(
      'interrupted after initdb',
    )
    assert.equal(process.umask(), mask)
    await expect(stat(join(dir, 'pg'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(stat(join(dir, '.db-new'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    const saved = await readFile(file, 'utf8')
    const staging = join(dir, '.pg-init-abcdef1234567890')
    await mkdir(staging)
    await writeFile(join(staging, 'PG_VERSION'), 'partial')
    using _failed = vi
      .spyOn(EmbeddedPostgres.prototype, 'start')
      .mockRejectedValueOnce(new Error('before role creation'))
    await expect(withFolder(dir, startPostgres)).rejects.toThrow(
      'did not start',
    )
    const cluster = await stat(join(dir, 'pg'))
    await withFolder(dir, async (folder) => {
      const pg = await startPostgres(folder)
      await pg.stop()
    })
    assert.equal((await stat(join(dir, 'pg'))).ino, cluster.ino)
    assert.equal(await readFile(file, 'utf8'), saved)
    assert.equal(await readFile(join(staging, 'PG_VERSION'), 'utf8'), 'partial')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)

it('stops after a bad application login and reopens without replacing data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  const file = join(dir, 'db.json')
  try {
    await withFolder(dir, async (folder) => {
      await folder.begin()
      const pg = await startPostgres(folder)
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const owner = yield* Database.connect(pg.ownerUrl)
            yield* owner.query('create table saved as select 42 as value')
          }).pipe(Effect.scoped),
        )
      } finally {
        await pg.stop()
      }
      await writeFile(join(dir, 'token'), 'saved')
      await folder.finish()
    })
    const saved = await readFile(file, 'utf8')
    const wrong = JSON.parse(saved)
    wrong.app.password = '0'.repeat(64)
    await writeFile(file, JSON.stringify(wrong))
    await expect(
      withFolder(dir, async (folder) => {
        const pg = await startPostgres(folder)
        await pg.stop()
      }),
    ).rejects.toThrow('db.json')
    await expect(stat(join(dir, 'pg', 'postmaster.pid'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(wrong))
    await writeFile(file, saved)
    await withFolder(dir, async (folder) => {
      const pg = await startPostgres(folder)
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const owner = yield* Database.connect(pg.ownerUrl)
            assert.deepStrictEqual(yield* owner.query('select * from saved'), [
              { value: 42 },
            ])
            yield* owner.query('drop role nigel_app')
          }).pipe(Effect.scoped),
        )
      } finally {
        await pg.stop()
      }
    })
    await expect(
      withFolder(dir, async (folder) => {
        const pg = await startPostgres(folder)
        await pg.stop()
      }),
    ).rejects.toThrow('roles')
    assert.equal(await readFile(file, 'utf8'), saved)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)

it('a private server keeps its two roles and the migrated database across starts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  const file = join(dir, 'db.json')
  const mask = process.umask()
  try {
    let saved: string | undefined
    for (const first of [true, false]) {
      const pg = await startPostgres(dir)
      try {
        assert.equal(
          pg.notes.some((note) => note.includes('power loss')),
          process.platform === 'darwin',
        )
        assert.equal(process.umask(), mask)
        assert.equal((await stat(file)).mode & 0o777, 0o600)
        const text = await readFile(file, 'utf8')
        saved ??= text
        assert.equal(text, saved)
        const { owner, app } = JSON.parse(text)
        assert.match(owner.password, /^[a-f0-9]{64}$/u)
        assert.match(app.password, /^[a-f0-9]{64}$/u)
        assert.notEqual(owner.password, app.password)
        await Effect.runPromise(
          Effect.gen(function* () {
            const admin = yield* Database.connect(pg.ownerUrl)
            assert.deepStrictEqual(
              yield* admin.query(
                `select current_user as role, current_setting('listen_addresses') as host, current_setting('unix_socket_directories') as sockets`,
              ),
              [{ role: 'nigel_owner', host: '127.0.0.1', sockets: '' }],
            )
            assert.deepStrictEqual(
              yield* admin.query(
                'select distinct auth_method from pg_hba_file_rules',
              ),
              [{ auth_method: 'scram-sha-256' }],
            )
            if (first)
              yield* migrate(yield* readMigrations).pipe(
                Effect.provideService(Database, admin),
              )
            const db = yield* Database.connect(pg.appUrl)
            assert.deepStrictEqual(
              yield* db.query('select current_user as role'),
              [{ role: 'nigel_app' }],
            )
            const denied = yield* Effect.flip(db.query('delete from events'))
            assert.equal(denied.code, '42501')
          }).pipe(Effect.scoped),
        )
      } finally {
        await pg.stop()
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)

it('refuses a partial cluster without creating credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  try {
    await mkdir(join(dir, 'pg', 'occupied'), { recursive: true })
    await expect(startPostgres(dir)).rejects.toThrow('Incomplete PostgreSQL')
    await expect(stat(join(dir, 'db.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('stop returns after a crash even when the stale pid names a live process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  try {
    const pg = await startPostgres(dir)
    const file = join(dir, 'pg', 'postmaster.pid')
    const text = await readFile(file, 'utf8')
    const pid = Number(text.split('\n')[0])
    process.kill(pid, 'SIGKILL')
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH'
        }
      })
      .toBe(true)
    // Model pid reuse without waiting for the OS to cycle through its ids.
    await writeFile(file, text.replace(/^\d+/u, String(process.pid)))
    assert.equal(
      await Promise.race([
        pg.stop().then(() => 'stopped'),
        wait(1000, 'hung', { ref: false }),
      ]),
      'stopped',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)
