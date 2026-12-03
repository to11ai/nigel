// The server of the tests. Without NIGEL_TEST_DATABASE_URL every run starts
// its own embedded-postgres and removes it at the end.
//
// A server that NIGEL_TEST_DATABASE_URL names serves one run at a time.
// Why: every run sets the password of `nigel_app`, so a second run would lock
// the first one out.

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'
import type { TestProject } from 'vitest/node'
import { connect } from '../../src/store/db.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    pgOwnerUrl: string
    pgAppUrl: string
  }
}

const folderPrefix = 'nigel-test-'
// A start takes seconds. A folder without a server that is older than this
// belongs to a run that was interrupted while it started.
const startGraceMs = 60 * 60 * 1000

let server: EmbeddedPostgres | undefined

export async function setup(project: TestProject): Promise<void> {
  // Why `||` and not `??`: with an empty variable the client would turn to
  // the server that the machine has by default.
  const ownerUrl = process.env.NIGEL_TEST_DATABASE_URL || (await startServer())
  project.provide('pgOwnerUrl', ownerUrl)
  project.provide('pgAppUrl', await createAppRole(ownerUrl))
}

export async function teardown(): Promise<void> {
  // The server is not persistent, so stopping it also removes its folder.
  await server?.stop()
}

async function startServer(): Promise<string> {
  await removeDeadFolders()
  const port = await freePort()
  // Why a random password: the library would start the server with a password
  // that everyone knows.
  const password = randomBytes(16).toString('hex')
  // Why the log is not printed: the server logs every statement that a test
  // expects to fail. NIGEL_TEST_DATABASE_LOG=1 prints it, for a failure that
  // only the server explains. Without it the log shows only when the server
  // does not start.
  const print = Boolean(process.env.NIGEL_TEST_DATABASE_LOG)
  const startLog: string[] = []
  let started = false
  const folder = await mkdtemp(join(tmpdir(), folderPrefix))
  server = new EmbeddedPostgres({
    databaseDir: folder,
    port,
    user: 'nigel_owner',
    password,
    persistent: false,
    autoRehydrateSymlinks: true,
    // Why 1000: every test database has its own connections, and the test
    // files run side by side. Why the address: the URL below names it, and
    // the server would otherwise also listen on the IPv6 loopback.
    postgresFlags: [
      '-c',
      'max_connections=1000',
      '-c',
      'listen_addresses=127.0.0.1',
    ],
    onLog: (message) => {
      if (print) process.stderr.write(message)
      else if (!started) startLog.push(message)
    },
  })
  try {
    await server.initialise()
    await server.start()
  } catch (cause) {
    await rm(folder, { recursive: true, force: true })
    throw new Error(`the test server did not start\n${startLog.join('')}`, {
      cause,
    })
  }
  started = true
  // A run that is interrupted does not reach teardown(), and nothing else
  // stops the server or removes the folder.
  // Why only from here on, and why the wait: a folder that is removed under
  // a server that still starts or still writes leaves shared memory or a
  // part of itself behind.
  process.once('exit', () => {
    // An exit handler cannot wait for a promise. stop() signals the server
    // before its first await, and the server removes postmaster.pid as the
    // last step of its shutdown.
    void server?.stop()
    const pidFile = join(folder, 'postmaster.pid')
    const deadline = Date.now() + 5000
    while (existsSync(pidFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
    if (!existsSync(pidFile)) {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  return `postgres://nigel_owner:${password}@127.0.0.1:${port}/postgres`
}

// A run that was killed leaves its folder, and sometimes its server.
async function removeDeadFolders(): Promise<void> {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(folderPrefix)) continue
    const folder = join(tmpdir(), name)
    if (await isDead(folder)) {
      await rm(folder, { recursive: true, force: true })
    }
  }
}

// A folder stays when its server still runs: another run may own it.
async function isDead(folder: string): Promise<boolean> {
  const pid = serverPid(folder)
  if (pid !== undefined) return !isRunning(pid)
  // No server has the folder. Its run is about to start one, or it was
  // interrupted before it did.
  const made = await stat(folder).catch(() => undefined)
  return made !== undefined && Date.now() - made.mtimeMs > startGraceMs
}

// The first line of postmaster.pid is the process id of the server. It is
// negative while initdb runs.
function serverPid(folder: string): number | undefined {
  try {
    const pidFile = readFileSync(join(folder, 'postmaster.pid'), 'utf8')
    const pid = Math.abs(Number.parseInt(pidFile, 10))
    return pid > 0 ? pid : undefined
  } catch {
    return undefined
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

async function createAppRole(ownerUrl: string): Promise<string> {
  const password = randomBytes(16).toString('hex')
  const owner = connect(ownerUrl)
  try {
    const [current] = await owner`select current_user as role`
    if (current?.role !== 'nigel_owner') {
      throw new Error(
        `NIGEL_TEST_DATABASE_URL must log in as the role nigel_owner, and it logs in as ${current?.role}`,
      )
    }
    const [role] =
      await owner`select 1 from pg_roles where rolname = 'nigel_app'`
    // A server that NIGEL_TEST_DATABASE_URL names can have the role from an
    // earlier run, with a password that this run does not know.
    // The statement takes no parameter. The password is hex, so it needs no
    // escaping.
    await owner.unsafe(
      `${role ? 'alter' : 'create'} role nigel_app login password '${password}'`,
    )
  } finally {
    await owner.end()
  }
  const appUrl = new URL(ownerUrl)
  appUrl.username = 'nigel_app'
  appUrl.password = password
  return appUrl.href
}
