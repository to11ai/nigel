import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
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

let server: EmbeddedPostgres | undefined

export async function setup(project: TestProject): Promise<void> {
  const ownerUrl = process.env.NIGEL_TEST_DATABASE_URL ?? (await startServer())
  project.provide('pgOwnerUrl', ownerUrl)
  project.provide('pgAppUrl', await createAppRole(ownerUrl))
}

export async function teardown(): Promise<void> {
  // The server is not persistent, so stopping it also removes its folder.
  await server?.stop()
}

async function startServer(): Promise<string> {
  const port = await freePort()
  // Why a random password: the library would start the server with a password
  // that everyone knows.
  const password = randomBytes(16).toString('hex')
  // Why the log is kept and not printed: the server logs every statement
  // that a test expects to fail. The log matters only when the server does
  // not start.
  const log: string[] = []
  const folder = await mkdtemp(join(tmpdir(), 'nigel-test-'))
  server = new EmbeddedPostgres({
    databaseDir: folder,
    port,
    user: 'nigel_owner',
    password,
    persistent: false,
    autoRehydrateSymlinks: true,
    onLog: (message) => {
      log.push(message)
    },
  })
  try {
    await server.initialise()
    await server.start()
  } catch (cause) {
    await rm(folder, { recursive: true, force: true })
    throw new Error(`the test server did not start\n${log.join('')}`, {
      cause,
    })
  }
  return `postgres://nigel_owner:${password}@127.0.0.1:${port}/postgres`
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
