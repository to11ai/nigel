// The server of the tests. Without NIGEL_TEST_DATABASE_URL every test run
// starts its own embedded PostgreSQL and stops it at the end. Stopping it also
// removes its folder, because the server is not persistent.
//
// A server that NIGEL_TEST_DATABASE_URL names serves one run at a time.
// Why: every run sets the password of `nigel_app`, so a second run would lock
// the first one out.

import { randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import type { TestProject } from 'vitest/node'
import { Database } from '../../src/store/database.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    /**
     * Logs in as `nigel_owner` to the database `postgres` of the embedded
     * server, or to the database that NIGEL_TEST_DATABASE_URL names.
     */
    databaseOwnerAddress: string
    /** Logs in as `nigel_app` to the same database. */
    databaseAppAddress: string
  }
}

let server: TestServer | undefined

export async function setup(project: TestProject): Promise<void> {
  // Why `||` and not `??`: an empty value starts the embedded server, and
  // does not turn the driver to the server that the machine has by default.
  let ownerAddress = process.env.NIGEL_TEST_DATABASE_URL || undefined
  if (ownerAddress === undefined) {
    server = await startServer()
    ownerAddress = server.address
  }
  const appPassword = randomBytes(16).toString('hex')
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Database.connect(ownerAddress)
      const [current] = yield* owner.query('select current_user as role')
      if (current?.role !== 'nigel_owner') {
        return yield* Effect.die(
          new Error(
            `NIGEL_TEST_DATABASE_URL must log in as the role nigel_owner, and it logs in as ${String(current?.role)}`,
          ),
        )
      }
      // A server that NIGEL_TEST_DATABASE_URL names can have the role from an
      // earlier run, with a password that this run does not know.
      const role = yield* owner.query(
        `select 1 from pg_roles where rolname = 'nigel_app'`,
      )
      // The password is hex, so it needs no escaping.
      yield* owner.query(
        `${role.length === 1 ? 'alter' : 'create'} role nigel_app login password '${appPassword}'`,
      )
    }).pipe(Effect.scoped),
  )
  const appAddress = new URL(ownerAddress)
  appAddress.username = 'nigel_app'
  appAddress.password = appPassword
  project.provide('databaseOwnerAddress', ownerAddress)
  project.provide('databaseAppAddress', appAddress.href)
}

export async function teardown(): Promise<void> {
  await server?.stop()
}

export interface TestServer {
  /** Logs in as `nigel_owner` to the database `postgres`. */
  readonly address: string
  /** Stops the server and removes its folder. */
  stop(): Promise<void>
}

/**
 * Starts an embedded server in a new folder in `directory`, after it removed
 * the folders that killed runs left there. When the server does not start,
 * the error holds its log and the folder is removed.
 */
export async function startServer(
  options: { directory?: string; port?: number } = {},
): Promise<TestServer> {
  const directory = options.directory ?? tmpdir()
  await removeDeadFolders(directory)
  const port = options.port ?? (await freePort())
  // Why a random password: the library would start the server with a
  // password that everyone knows.
  const password = randomBytes(16).toString('hex')
  // Why the log is not printed: the server logs every statement that a test
  // expects to fail. It is kept until the server has started, and shown when
  // it does not start. NIGEL_TEST_DATABASE_LOG=1 prints it as it comes, for a
  // failure that only the server explains.
  const print = process.env.NIGEL_TEST_DATABASE_LOG === '1'
  const log: string[] = []
  let started = false
  const folder = await mkdtemp(join(directory, folderPrefix))
  const postgres = new EmbeddedPostgres({
    databaseDir: folder,
    port,
    user: 'nigel_owner',
    password,
    authMethod: 'scram-sha-256',
    persistent: false,
    // Why: the install script of the packages with the binaries is denied,
    // and this makes the links that it would make.
    autoRehydrateSymlinks: true,
    postgresFlags: [
      // Why: every test database has connections of its own, and the test
      // files run side by side.
      '-c',
      'max_connections=1000',
      // Why: the server is reached over the loopback address alone, and not
      // over the IPv6 loopback or a socket file in a shared folder.
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      'unix_socket_directories=',
    ],
    onLog: (message) => {
      if (print) process.stderr.write(message)
      if (!started) log.push(message)
    },
  })
  try {
    await postgres.initialise()
    await postgres.start()
  } catch (cause) {
    await rm(folder, { recursive: true, force: true })
    throw new Error(`the test server did not start\n${log.join('')}`, {
      cause,
    })
  }
  started = true
  log.length = 0
  // A run that is interrupted does not reach its teardown. embedded-postgres
  // stops its servers on SIGINT and SIGTERM, but Vitest ends the process
  // right after either signal, before the folder is removed, and on an exit
  // embedded-postgres does nothing at all.
  // Why only from here on, and why the wait: a folder that is removed under a
  // server that still starts or still writes leaves shared memory or a part
  // of itself behind.
  const stopOnExit = () => {
    // An exit handler cannot wait for a promise. stop() signals the server
    // before its first await, and the server removes postmaster.pid as the
    // last step of its shutdown.
    void postgres.stop()
    const pidFile = join(folder, 'postmaster.pid')
    const deadline = Date.now() + 5000
    while (existsSync(pidFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
    if (!existsSync(pidFile)) {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  process.once('exit', stopOnExit)
  return {
    address: `postgres://nigel_owner:${password}@127.0.0.1:${port}/postgres`,
    stop: async () => {
      process.off('exit', stopOnExit)
      await postgres.stop()
    },
  }
}

const folderPrefix = 'nigel-test-'
// A start takes seconds. A folder without a server that is older than this
// belongs to a run that was interrupted while it started.
const startGraceMs = 60 * 60 * 1000

/**
 * Removes the folders in `directory` that killed runs left behind: a folder
 * of a test run whose server is dead, or that has no server and is older than
 * a start takes. A folder whose server still runs stays: another run may own
 * it.
 */
export async function removeDeadFolders(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (!name.startsWith(folderPrefix)) continue
    const folder = join(directory, name)
    if (await isDead(folder)) {
      await rm(folder, { recursive: true, force: true })
    }
  }
}

async function isDead(folder: string): Promise<boolean> {
  const pid = await serverPid(folder)
  if (pid !== undefined) return !isRunning(pid)
  // No server has the folder. Its run is about to start one, or it was
  // interrupted before it did.
  const made = await stat(folder).catch(() => undefined)
  return made !== undefined && Date.now() - made.mtimeMs > startGraceMs
}

// The first line of postmaster.pid is the process id of the server. It is
// negative while initdb runs the server on its own.
async function serverPid(folder: string): Promise<number | undefined> {
  const pidFile = await readFile(join(folder, 'postmaster.pid'), 'utf8').catch(
    () => undefined,
  )
  if (pidFile === undefined) return undefined
  const pid = Math.abs(Number.parseInt(pidFile, 10))
  return pid > 0 ? pid : undefined
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process runs and belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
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
