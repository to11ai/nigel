import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { startPostgres } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'

it('a private server keeps its two roles and the migrated database across starts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  const file = join(dir, 'db.json')
  const mask = process.umask()
  try {
    let saved: string | undefined
    for (const first of [true, false]) {
      const pg = await startPostgres(dir)
      try {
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

it('a failed initialization restores the process umask', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-local-'))
  const mask = process.umask()
  try {
    await mkdir(join(dir, 'pg', 'occupied'), { recursive: true })
    await expect(startPostgres(dir)).rejects.toThrow(/init script failed/u)
    assert.equal(process.umask(), mask)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
