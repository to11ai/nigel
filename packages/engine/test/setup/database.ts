// Without NIGEL_TEST_DATABASE_URL the database project starts its own
// embedded PostgreSQL and stops it at the end. Stopping it also
// removes its folder, because the server is not persistent.
//
// A server that NIGEL_TEST_DATABASE_URL names serves one run at a time.
// Why: every run sets the password of `nigel_app`, so a second run would lock
// the first one out.

import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { constants, existsSync, rmSync, watch } from 'node:fs'
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Effect } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import type { TestProject } from 'vitest/node'
import { freePort } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    /**
     * Logs in as `nigel_owner` to the database `postgres` of the embedded
     * server, or to the database that NIGEL_TEST_DATABASE_URL names.
     */
    databaseOwnerAddress: string
    /** Logs in as `nigel_app` to the same database. */
    databaseAppAddress: string
    databaseTemplate: 'nigel_migrated' | null
  }
}

let server: TestServer | undefined

export async function serverDirectory(directory?: string, memory?: string) {
  if (directory === undefined) {
    if (process.env.NIGEL_TEST_PRIVATE_TMPDIR === '1') return privateDirectory()
    directory = tmpdir()
    if (process.platform === 'linux') memory = '/dev/shm'
  }
  // Why sweep both first: abandoned servers can leave too little free space.
  await removeDeadFolders(directory)
  if (!memory || memory === directory) return directory
  try {
    await access(memory, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch {
    // A container need not provide a writable shared memory mount.
    return directory
  }
  await removeDeadFolders(memory)
  if (process.env.CI === 'true' && directory === '/tmp') {
    const space = await statfs(memory).catch(() => undefined)
    if (space && space.bavail * space.bsize >= 2 * 1024 ** 3) return memory
  }
  return directory
}

export async function setup(project: TestProject): Promise<void> {
  if (process.env.CI === 'true') console.log('nigel-progress database-start')
  // Why `||` and not `??`: an empty value starts the embedded server, and
  // does not turn the driver to the server that the machine has by default.
  let ownerAddress = process.env.NIGEL_TEST_DATABASE_URL || undefined
  // Why only for a single run on our own server: a watch may see new
  // migrations, and the contributor's server outlives the run.
  const template =
    ownerAddress === undefined && !project.config.watch
      ? 'nigel_migrated'
      : null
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
      if (template) {
        yield* owner.query(`create database ${template}`)
        const address = new URL(ownerAddress)
        address.pathname = `/${template}`
        yield* readMigrations.pipe(
          Effect.flatMap(migrate),
          Effect.provide(Database.layer(address.href)),
        )
        yield* owner.query(`alter database ${template} allow_connections false`)
      }
    }).pipe(Effect.scoped),
  )
  const appAddress = new URL(ownerAddress)
  appAddress.username = 'nigel_app'
  appAddress.password = appPassword
  project.provide('databaseOwnerAddress', ownerAddress)
  project.provide('databaseAppAddress', appAddress.href)
  project.provide('databaseTemplate', template)
  if (process.env.CI === 'true') console.log('nigel-progress database-ready')
}

export async function teardown(): Promise<void> {
  if (process.env.CI === 'true') console.log('nigel-progress cleanup-start')
  await server?.stop()
  if (process.env.CI === 'true') console.log('nigel-progress cleanup-end')
}

export interface TestServer {
  /** Logs in as `nigel_owner` to the database `postgres`. */
  readonly address: string
  /** Stops the server and removes its folder. */
  stop(): Promise<void>
}

let nextPort = 20_000

// Why: a system-assigned port can go before its user binds it. Start below
// the observed Linux ephemeral range (32768–60999), not a portable guarantee.
// Holding the neighbour coordinates cooperating tests; the server port stays
// free, so another program can still bind it explicitly.
export async function holdPort() {
  while (true) {
    const port = nextPort
    nextPort += 2
    const neighbour = createServer()
    try {
      await once(neighbour.listen(port + 1, '127.0.0.1'), 'listening')
      await freePort(port)
      return {
        port,
        [Symbol.asyncDispose]: () => neighbour[Symbol.asyncDispose](),
      }
    } catch (error) {
      if (neighbour.listening) await neighbour[Symbol.asyncDispose]()
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
}

/**
 * Starts an embedded server in a new folder in `directory`, after it removed
 * the folders that killed runs left there. When the server does not start,
 * the error holds its log and the folder is removed.
 */
export async function startServer(
  options: { directory?: string; port?: number } = {},
): Promise<TestServer> {
  const directory = await serverDirectory(options.directory)
  await using starting = new AsyncDisposableStack()
  const port = options.port ?? starting.use(await holdPort()).port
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
  const folder = await newFolder(directory)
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
      // Why: the server looks for a deadlock only after this time, one
      // second by default, and the helper for tests makes a deadlock a
      // defect. A test that causes one then fails at once.
      '-c',
      'deadlock_timeout=50ms',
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
    if (existsSync(pidFile)) {
      // Why a child: the exiting process cannot dispatch filesystem events.
      /* external deadline: leave the cluster intact if shutdown stalls */ spawnSync(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs')
          const watcher = fs.watch(process.argv[1], check)
          function check() { if (!fs.existsSync(process.argv[2])) watcher.close() }
          check()`,
          folder,
          pidFile,
        ],
        { timeout: 5000, stdio: 'ignore' },
      )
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
      // Why: embedded-postgres waits for the end of its server, and for one
      // that has already ended it waits for ever. Nothing is awaited between
      // this check and stop(), which listens for that end at once.
      const pid = await serverPid(folder)
      if (pid !== undefined && canBeServerOf(pid, folder)) {
        await postgres.stop()
      } else {
        await rm(folder, { recursive: true, force: true })
      }
    },
  }
}

const folderPrefix = 'nigel-test-'

// The name of a folder holds the process id of the run that made it.
// Why in the name: a run that is killed with SIGKILL runs no code at all, and
// its server runs on. The next run can then tell its folder from that of a run
// that lives. initdb wants an empty folder, so a file in it would come only
// after initdb.
function newFolder(directory: string): Promise<string> {
  return mkdtemp(join(directory, `${folderPrefix}${process.pid}-`))
}

/**
 * Removes the folders in `directory` that killed runs left behind: a folder
 * of a test run that has ended. A server that still holds such a folder is
 * stopped first. The folder of a run that lives stays, with its server.
 */
export async function removeDeadFolders(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const run = new RegExp(`^${folderPrefix}(\\d+)-`).exec(name)?.[1]
    if (run === undefined) continue
    const folder = join(directory, name)
    // Why the catch: the temporary folder is shared. A folder that this run
    // cannot remove, such as one of another user, must not stop every run,
    // and neither must one that its own run removes meanwhile.
    try {
      if (isRunning(Number(run)) && (await isRunOf(Number(run), folder))) {
        continue
      }
      if (await stopServer(folder)) {
        await rm(folder, { recursive: true, force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      process.stderr.write(
        `nigel: could not remove the test folder ${folder}: ${error}\n`,
      )
    }
  }
}

/**
 * Says whether the process `pid` can be the run that made `folder`: it started
 * before the folder last changed. Why: the id of a run that was killed can
 * belong to another process by now, which would keep the folder and its
 * server for good. A process whose start this cannot read counts as the run.
 */
async function isRunOf(pid: number, folder: string): Promise<boolean> {
  const changed = (await stat(folder)).mtimeMs
  try {
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', `${pid}`], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim()
    const startedMs = Date.parse(`${started} UTC`)
    // Why keep an ambiguous match: ps reports only whole seconds.
    return Number.isNaN(startedMs) || startedMs <= changed + 1000
  } catch {
    return true
  }
}

/**
 * Stops the server that holds `folder`, if one does, with a fast shutdown.
 * Says whether no server holds the folder any more.
 * Why the wait: a folder that is removed under a server that still writes
 * leaves a part of itself behind.
 */
async function stopServer(folder: string): Promise<boolean> {
  const pid = await serverPid(folder)
  if (pid === undefined || !isServerOf(pid, folder)) return true
  try {
    process.kill(pid, 'SIGINT')
  } catch {
    return false
  }
  // The server removes postmaster.pid as the last step of its shutdown. It is
  // not a child of this run, so its end cannot be awaited.
  const pidFile = join(folder, 'postmaster.pid')
  const signal =
    /* external deadline: stop watching an orphan that will not exit */ AbortSignal.timeout(
      10_000,
    )
  return new Promise((resolve, reject) => {
    const watcher = watch(folder, { signal }, check)
    watcher.once('error', reject)
    watcher.once('close', () => resolve(!existsSync(pidFile)))
    function check() {
      if (!existsSync(pidFile)) watcher.close()
    }
    check()
  })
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

// Why the command line is read: the process id in a postmaster.pid that a
// killed server left can belong to another process by now, which must not be
// stopped.
function isServerOf(pid: number, folder: string): boolean {
  try {
    const args = execFileSync('ps', ['-ww', '-o', 'args=', '-p', `${pid}`], {
      encoding: 'utf8',
    })
    // Why the whole name: the folder of another run can begin with the name
    // of this one, and its server must not be stopped for it.
    return `${args.trimEnd()} `.includes(`-D ${folder} `)
  } catch (error) {
    // ps ends with 1 when no such process runs. Without ps this run cannot
    // tell, so the error reaches the sweep, which leaves the folder alone.
    if ((error as { status?: number | null }).status === 1) return false
    throw error
  }
}

// Without ps this run cannot tell, and the process counts as the server.
function canBeServerOf(pid: number, folder: string): boolean {
  try {
    return isServerOf(pid, folder)
  } catch {
    return true
  }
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

// Why no sweep: inside a PID namespace, live host servers look dead.
async function privateDirectory() {
  const path = process.env.TMPDIR
  const directory = path && isAbsolute(path) ? await realpath(path) : undefined
  if (!directory || ['/', '/tmp', '/dev/shm'].includes(directory)) {
    throw new Error('The test server requires a private TMPDIR')
  }
  return directory
}
