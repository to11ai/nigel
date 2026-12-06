// The server of the tests. Every test run starts its own embedded PostgreSQL
// and stops it at the end. Stopping it also removes its folder, because the
// server is not persistent.

import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import type { TestProject } from 'vitest/node'
import { Database } from '../../src/store/database.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    /** Logs in as `nigel_owner` to the database `postgres`. */
    databaseOwnerAddress: string
    /** Logs in as `nigel_app` to the database `postgres`. */
    databaseAppAddress: string
  }
}

let server: EmbeddedPostgres | undefined

export async function setup(project: TestProject): Promise<void> {
  const port = await freePort()
  // Why random passwords: the library would start the server with a password
  // that everyone knows.
  const ownerPassword = randomBytes(16).toString('hex')
  server = new EmbeddedPostgres({
    databaseDir: await mkdtemp(join(tmpdir(), 'nigel-test-')),
    port,
    user: 'nigel_owner',
    password: ownerPassword,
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
    onLog: () => {},
  })
  await server.initialise()
  await server.start()
  const ownerAddress = `postgres://nigel_owner:${ownerPassword}@127.0.0.1:${port}/postgres`
  const appPassword = randomBytes(16).toString('hex')
  await Effect.runPromise(
    Database.connect(ownerAddress).pipe(
      // The password is hex, so it needs no escaping.
      Effect.flatMap((owner) =>
        owner.query(`create role nigel_app login password '${appPassword}'`),
      ),
      Effect.scoped,
    ),
  )
  project.provide('databaseOwnerAddress', ownerAddress)
  project.provide(
    'databaseAppAddress',
    `postgres://nigel_app:${appPassword}@127.0.0.1:${port}/postgres`,
  )
}

export async function teardown(): Promise<void> {
  await server?.stop()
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
