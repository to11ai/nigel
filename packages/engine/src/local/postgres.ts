import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Cause, Effect, Exit, Schema, Semaphore } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import { startProcess } from '../sandbox/process-guard.mjs'
import { Database } from '../store/database.ts'
import {
  MigrationChangedError,
  migrate,
  readMigrations,
} from '../store/migrate.ts'
import { unreadableTasks } from '../store/unreadable-tasks.ts'
import { LocalError } from './error.ts'
import type { Folder } from './folder.ts'

const host = '127.0.0.1'
const name = 'postgres'

export async function freePort(port = 0, exclude?: number): Promise<number> {
  await using probe = createServer()
  probe.listen(port, host)
  await once(probe, 'listening')
  const address = probe.address()
  if (address === null || typeof address === 'string')
    throw new LocalError('the probe for a free port got no address')
  // Keep the excluded port bound until the OS assigns a different one.
  if (address.port === exclude) return await freePort()
  return address.port
}

const password = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
const credentials = Schema.Struct({
  owner: Schema.Struct({ user: Schema.Literal('nigel_owner'), password }),
  app: Schema.Struct({ user: Schema.Literal('nigel_app'), password }),
})

// Why serialize initdb: the library writes a temporary password file using
// the process umask. Two overlapping starts could restore it out of order.
const init = Semaphore.makeUnsafe(1)

// The pinned library waits for an exit event even if the child has exited.
// It exposes no liveness check. Use its child handle, never a reusable pid,
// also when the library's own signal handler calls stop.
class LocalPostgres extends EmbeddedPostgres {
  override async initialise() {
    const target = this.options.databaseDir
    const stage = join(
      target,
      '..',
      `.pg-init-${randomBytes(8).toString('hex')}`,
    )
    await mkdir(stage, { mode: 0o700 })
    this.options.databaseDir = stage
    try {
      await super.initialise()
      await rename(stage, target)
    } catch (error) {
      await rm(stage, { recursive: true, force: true })
      throw error
    } finally {
      this.options.databaseDir = target
    }
  }

  async selectPort(apiPort?: number) {
    this.options.port = await freePort(0, apiPort)
    return this.options.port
  }

  override async stop() {
    const child = Reflect.get(this, 'process')
    if (child && (child.exitCode !== null || child.signalCode !== null)) return
    await super.stop()
  }
}

async function readCredentials(file: string) {
  try {
    const pair = Schema.decodeUnknownSync(credentials)(
      JSON.parse(await readFile(file, 'utf8')),
      { onExcessProperty: 'error' },
    )
    if (pair.owner.password !== pair.app.password) return pair
  } catch {
    // Schema and JSON diagnostics can contain the passwords.
  }
  throw new LocalError('Missing or invalid PostgreSQL credentials in db.json')
}

function ps(pid: number, field: 'command' | 'ppid') {
  // Linux ps replaces characters it cannot print. Keep the original argument
  // boundaries too, so a space in the directory is never an argument break.
  if (field === 'command' && process.platform === 'linux')
    return readFile(`/proc/${pid}/cmdline`)
      .then((bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      .catch(() => '')
  return new Promise<string>((resolve, reject) => {
    const child = startProcess(
      ['/bin/ps', '-ww', '-p', String(pid), '-o', `${field}=`],
      field === 'command' ? { LC_ALL: 'en_US.UTF-8' } : {},
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let output = ''
    child.stdout?.setEncoding('utf8').on('data', (text) => {
      output += text
    })
    child.once('error', reject)
    child.once('close', (code) => resolve(code === 0 ? output.trim() : ''))
  })
}

const launchFile = 'nigel-launch.json'

function postgresFlags(launch: string | null) {
  return [
    '-c',
    `listen_addresses=${host}`,
    '-c',
    'unix_socket_directories=',
    ...(launch === null ? [] : ['-c', `nigel.launch_id=${launch}`]),
  ]
}

function serverCommand(directory: string, port: number, launch: string | null) {
  const args = [
    '/postgres',
    '-D',
    directory,
    '-p',
    String(port),
    ...postgresFlags(launch),
  ]
  return process.platform === 'linux' ? `${args.join('\0')}\0` : args.join(' ')
}

// Only the first four lines identify the launch. PostgreSQL updates the
// remaining lines as the server changes state.
function launchRecord(launch: string, record: string, sqlStart: string) {
  const [pid, directory, pidStart, port] = record.split('\n')
  return JSON.stringify({ launch, pid, directory, port, pidStart, sqlStart })
}

async function publishLaunch(
  directory: string,
  port: number,
  launch: string,
  pg: LocalPostgres,
  ownerUrl: string,
) {
  const child = Reflect.get(pg, 'process')
  const file = join(directory, 'postmaster.pid')
  const record = await readFile(file, 'utf8')
  const [id, path, started, service] = record.split('\n')
  const lock = await Database.claim(ownerUrl)
  if (!lock) throw new LocalError('Another control plane owns this database')
  try {
    if (
      !child?.pid ||
      id !== String(child.pid) ||
      path !== directory ||
      !started ||
      !/^[1-9]\d*$/u.test(started) ||
      service !== String(port) ||
      lock.directory !== path ||
      lock.launch !== launch ||
      !(await ps(child.pid, 'command')).endsWith(
        serverCommand(path, port, launch),
      ) ||
      (await ps(lock.backend, 'ppid')) !== id ||
      (await readFile(file, 'utf8')) !== record ||
      lock.lost
    )
      throw new LocalError('Cannot verify PostgreSQL launch')
    await using dir = await open(directory, 'r')
    const pending = join(directory, '.nigel-launch-new')
    await using handle = await open(pending, 'w', 0o600)
    await handle.writeFile(launchRecord(launch, record, lock.started))
    await handle.sync()
    await rename(pending, join(directory, launchFile))
    await dir.sync()
  } finally {
    await lock.release()
  }
}

async function recover(
  directory: string,
  owner: typeof credentials.Type.owner,
) {
  const file = join(directory, 'postmaster.pid')
  const readRecord = () =>
    readFile(file, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  const record = await readRecord()
  if (record === undefined) return
  const [id, path, started, service] = record.split('\n')
  const pid = Number(id)
  const port = Number(service)
  const ambiguous = new LocalError(
    'Cannot prove PostgreSQL ownership. Check postmaster.pid.',
  )
  if (
    !Number.isInteger(pid) ||
    pid <= 1 ||
    pid > 2147483647 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !path ||
    (await realpath(path)) !== (await realpath(directory))
  )
    throw ambiguous
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw ambiguous
    // Leave a stale record for PostgreSQL's own shared memory check.
    await freePort(port).catch(() => {
      throw ambiguous
    })
    return
  }
  const command = await ps(pid, 'command')
  const launch =
    /nigel\.launch_id=([a-f0-9]{32})\0?$/u.exec(command)?.[1] ?? null
  if (!command.endsWith(serverCommand(path, port, launch))) throw ambiguous
  const lock = await Database.claim(
    `postgres://${owner.user}:${owner.password}@${host}:${port}/${name}`,
  )
  if (!lock) throw new LocalError('Another control plane owns this database')
  try {
    if (lock.launch !== launch || lock.directory !== path) throw ambiguous
    if (launch === null) {
      if (lock.started.split('.')[0] !== started) throw ambiguous
    } else {
      // Why compare the exact bytes: nothing from the saved file supplies
      // the expected values, even when the two start samples disagree.
      const saved = await readFile(join(directory, launchFile), 'utf8').catch(
        () => undefined,
      )
      if (saved !== launchRecord(launch, record, lock.started))
        throw new LocalError(
          'Cannot prove PostgreSQL ownership. Check nigel-launch.json and postmaster.pid before stopping the server manually.',
        )
    }
    // A matching port and start time alone do not identify the signal target.
    if (
      (await readFile(file, 'utf8')) !== record ||
      (await ps(lock.backend, 'ppid')) !== id ||
      lock.lost
    )
      throw ambiguous
    process.kill(pid, 'SIGINT')
    // Fast shutdown disconnects clients before the final checkpoint finishes.
    // Wait for that server only, without imposing a deadline on disk writes.
    await lock.ownership
    const identity = `${id}\n${path}\n${started}\n${service}\n`
    while (true) {
      const current = await readRecord()
      if (current === undefined) return
      if (!current.startsWith(identity)) throw ambiguous
      if ((await ps(pid, 'command')) !== command) {
        if ((await readRecord()) === undefined) return
        throw ambiguous
      }
      await wait(100)
    }
  } finally {
    await lock.release()
  }
}

/** Pass the owned deployment, or a private temporary directory for tests. */
export async function startPostgres(folder: Folder | string, apiPort?: number) {
  if (process.getuid?.() === 0)
    throw new LocalError(
      'PostgreSQL cannot run as root. Start nigel as another user.',
    )
  const dataDir = typeof folder === 'string' ? folder : folder.path
  const state = typeof folder === 'string' ? 'temporary' : folder.state
  if (state === 'prepared' || state === 'new')
    throw new LocalError('Begin initialization before starting PostgreSQL')
  const entries = await readdir(dataDir)
  const databaseDir = join(dataDir, 'pg')
  const file = join(dataDir, 'db.json')
  const fresh = !entries.includes('pg')
  if (
    fresh &&
    state !== 'interrupted' &&
    !(state === 'temporary' && entries.length === 0)
  )
    throw new LocalError('Missing PostgreSQL database')
  if (!fresh && !(await readdir(databaseDir)).includes('PG_VERSION'))
    throw new LocalError('Incomplete PostgreSQL database')
  await using directory = await open(dataDir, 'r')
  if (fresh && !entries.includes('db.json')) {
    const pending = join(dataDir, '.db-new')
    await using handle = await open(pending, 'w', 0o600)
    await handle.writeFile(
      JSON.stringify({
        owner: {
          user: 'nigel_owner',
          password: randomBytes(32).toString('hex'),
        },
        app: { user: 'nigel_app', password: randomBytes(32).toString('hex') },
      }),
    )
    await handle.sync()
    await rename(pending, file)
    await directory.sync()
  }
  const { owner, app } = await readCredentials(file)
  if (!fresh && state !== 'temporary') await recover(databaseDir, owner)
  const launch = state === 'temporary' ? null : randomBytes(16).toString('hex')
  const pg = new LocalPostgres({
    databaseDir,
    ...owner,
    authMethod: 'scram-sha-256',
    persistent: true,
    autoRehydrateSymlinks: true,
    postgresFlags: postgresFlags(launch),
    onLog: () => {},
  })
  if (fresh)
    await Effect.runPromise(
      init.withPermit(
        Effect.promise(async () => {
          const mask = process.umask(0o077)
          try {
            await pg.initialise()
            await directory.sync()
          } finally {
            process.umask(mask)
          }
        }),
      ),
    )
  const port = await pg.selectPort(apiPort)
  await pg.start().catch((cause) => {
    throw new LocalError('PostgreSQL did not start.', { cause })
  })
  const url = ({ user, password }: typeof owner | typeof app) =>
    `postgres://${user}:${password}@${host}:${port}/${name}`
  const ownerUrl = url(owner)
  const stop = () => pg.stop()
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database.connect(ownerUrl)
        const role = yield* db.query(
          "select 1 from pg_roles where rolname = 'nigel_app'",
        )
        if (!role.length && (fresh || state === 'interrupted'))
          yield* db.query(
            `create role nigel_app login password '${app.password}'`,
          )
        const application = yield* Database.connect(url(app))
        yield* application.query('select 1')
      }).pipe(Effect.scoped),
    )
  } catch {
    await stop()
    throw new LocalError(
      'Cannot verify PostgreSQL roles and logins. Check db.json.',
    )
  }
  if (launch !== null) {
    try {
      await publishLaunch(databaseDir, port, launch, pg, ownerUrl)
    } catch (error) {
      await stop()
      throw error
    }
  }
  const notes =
    process.platform === 'darwin'
      ? ['On macOS a power loss can lose the last PostgreSQL commits.']
      : []
  return { ownerUrl, appUrl: url(app), host, port, name, stop, notes }
}

class MigrationFailed extends Schema.TaggedError<MigrationFailed>()(
  'MigrationFailed',
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** Keep the folder until stop completes. A lost session ends service. */
export async function startDatabase(
  folder: Folder,
  signal?: AbortSignal,
  apiPort?: number,
) {
  const pg = await startPostgres(folder, apiPort)
  let lock: Awaited<ReturnType<typeof Database.claim>>
  const stop = async () => {
    try {
      await lock?.release()
    } finally {
      await pg.stop()
    }
  }
  try {
    signal?.throwIfAborted()
    lock = await Database.claim(pg.appUrl)
    if (!lock) throw new LocalError('Another control plane owns this database')
    const session = lock
    const prepare = Effect.gen(function* () {
      yield* readMigrations.pipe(
        Effect.flatMap(migrate),
        Effect.provide(Database.layer(pg.ownerUrl)),
        Effect.mapError((error) =>
          error._tag === 'MigrationChangedError'
            ? error
            : new MigrationFailed({
                message: 'PostgreSQL migration failed',
                cause: error,
              }),
        ),
      )
      const app = yield* Database.connect(pg.appUrl)
      return yield* app.transaction(unreadableTasks)
    }).pipe(Effect.scoped)
    const result = await Effect.runPromiseExit(
      Effect.raceFirst(
        prepare,
        Effect.promise(() => session.ownership),
      ),
      { signal },
    )
    if (lock.lost)
      throw new LocalError(
        'Lost PostgreSQL ownership during startup. Restart nigel.',
      )
    if (Exit.isFailure(result)) {
      if (Cause.hasInterruptsOnly(result.cause)) signal?.throwIfAborted()
      const failure = Cause.squash(result.cause)
      if (
        failure instanceof MigrationFailed ||
        failure instanceof MigrationChangedError
      )
        throw new LocalError(failure.message, { cause: failure })
      throw failure
    }
    const faults = result.value
    if (faults.length)
      throw new LocalError(`Unreadable tasks: ${JSON.stringify(faults)}`)
    return {
      appUrl: pg.appUrl,
      database: { host: pg.host, port: pg.port, name: pg.name },
      notes: pg.notes,
      ownership: lock.ownership,
      stop,
    }
  } catch (error) {
    try {
      await stop()
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Database startup and cleanup failed',
      )
    }
    throw error
  }
}
