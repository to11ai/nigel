import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Effect, Schema, Semaphore } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import { Database } from '../store/database.ts'

const host = '127.0.0.1'
const name = 'postgres'

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, host, () => {
      const address = probe.address()
      probe.close(() => {
        if (address !== null && typeof address === 'object') {
          resolve(address.port)
        } else {
          reject(new Error('the probe for a free port got no address'))
        }
      })
    })
  })
}

const password = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
const credentials = Schema.Struct({
  owner: Schema.Struct({ user: Schema.Literal('nigel_owner'), password }),
  app: Schema.Struct({ user: Schema.Literal('nigel_app'), password }),
})

// Why serialize initdb: the library writes a temporary password file using
// the process umask. Two overlapping starts could restore it out of order.
const init = Semaphore.makeUnsafe(1)

/** The caller owns the data folder and stops the server before removing it. */
export async function startPostgres(dataDir: string) {
  if (process.getuid?.() === 0)
    throw new Error(
      'nigel up does not run as root, because Postgres does not. Start it as another user, or set NIGEL_DATABASE_URL and NIGEL_DATABASE_OWNER_URL.',
    )
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const databaseDir = join(dataDir, 'pg')
  const file = join(dataDir, 'db.json')
  const fresh = !existsSync(join(databaseDir, 'PG_VERSION'))
  if (fresh && !existsSync(file)) {
    await writeFile(
      file,
      JSON.stringify({
        owner: {
          user: 'nigel_owner',
          password: randomBytes(32).toString('hex'),
        },
        app: { user: 'nigel_app', password: randomBytes(32).toString('hex') },
      }),
      { mode: 0o600, flag: 'wx' },
    )
  }
  const { owner, app } = Schema.decodeUnknownSync(credentials)(
    JSON.parse(await readFile(file, 'utf8')),
  )
  const port = await freePort()
  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    ...owner,
    authMethod: 'scram-sha-256',
    persistent: true,
    autoRehydrateSymlinks: true,
    postgresFlags: [
      '-c',
      `listen_addresses=${host}`,
      '-c',
      'unix_socket_directories=',
    ],
    onLog: () => {},
  })
  if (fresh)
    await Effect.runPromise(
      init.withPermit(
        Effect.promise(async () => {
          const mask = process.umask(0o077)
          try {
            await pg.initialise()
          } finally {
            process.umask(mask)
          }
        }),
      ),
    )
  await pg.start().catch((cause) => {
    throw new Error(`PostgreSQL did not start on ${host}:${port}`, { cause })
  })
  const url = ({ user, password }: typeof owner | typeof app) =>
    `postgres://${user}:${password}@${host}:${port}/${name}`
  const ownerUrl = url(owner)
  const stop = async () => {
    // The library waits for an exit event even if the server already exited.
    // A killed server can leave its pid file behind.
    try {
      const pid = readFileSync(
        join(databaseDir, 'postmaster.pid'),
        'utf8',
      ).split('\n')[0]
      process.kill(Number(pid), 0)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ESRCH') return
      throw error
    }
    await pg.stop()
  }
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database.connect(ownerUrl)
        const role = yield* db.query(
          "select 1 from pg_roles where rolname = 'nigel_app'",
        )
        if (!role.length)
          yield* db.query(
            `create role nigel_app login password '${app.password}'`,
          )
      }).pipe(Effect.scoped),
    )
  } catch (error) {
    await stop()
    throw error
  }
  return { ownerUrl, appUrl: url(app), host, port, name, stop }
}
