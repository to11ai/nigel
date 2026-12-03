import { randomBytes } from 'node:crypto'
import { afterAll, inject, onTestFinished } from 'vitest'
import { connect, type Db } from '../../src/store/db.ts'

interface TestDbs {
  name: string
  db: Db
  owner: Db
}

// Databases that were taken outside a test, for example in beforeAll. No
// test owns them, so they live until the file ends.
const ofTheFile: TestDbs[] = []

// Why this hook is registered here and not inside testDbs(): vitest takes it
// only while it collects a test file, which is when the file imports this
// module. It drops an afterAll that running code registers, without an error.
afterAll(async () => {
  const errors: unknown[] = []
  for (const dbs of ofTheFile.splice(0)) {
    // One database that cannot be dropped must not keep the others.
    await drop(dbs).catch((error: unknown) => errors.push(error))
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'a test database could not be dropped')
  }
})

/**
 * A fresh database. A test that takes it has it until the test ends. A hook
 * that takes it, such as beforeAll, has it until the test file ends.
 * `db` has the role of the control plane, `nigel_app`. `owner` has the owner
 * role, `nigel_owner`, for what the control plane itself may not do.
 */
export async function testDbs(): Promise<{ db: Db; owner: Db }> {
  // The name is hex behind a fixed prefix, so it needs no quoting.
  const name = `t_${randomBytes(6).toString('hex')}`
  await onServer(`create database ${name}`)
  const dbs = {
    name,
    db: connect(inDatabase(inject('pgAppUrl'), name)),
    owner: connect(inDatabase(inject('pgOwnerUrl'), name)),
  }
  try {
    // Why not at the end of the file: a file with many tests would hold
    // every database and its connections until then, and the server has a
    // limit of connections.
    onTestFinished(() => drop(dbs))
  } catch {
    // vitest refuses the hook outside a test.
    ofTheFile.push(dbs)
  }
  return { db: dbs.db, owner: dbs.owner }
}

export async function testDb(): Promise<Db> {
  return (await testDbs()).db
}

async function drop({ name, db, owner }: TestDbs): Promise<void> {
  // Why the timeout and the force: a test that failed can leave a statement
  // that never ends, and the database must go all the same.
  await Promise.allSettled([db.end({ timeout: 2 }), owner.end({ timeout: 2 })])
  await onServer(`drop database ${name} with (force)`)
}

async function onServer(statement: string): Promise<void> {
  const server = connect(inject('pgOwnerUrl'))
  try {
    await server.unsafe(statement)
  } finally {
    await server.end()
  }
}

function inDatabase(url: string, name: string): string {
  const next = new URL(url)
  next.pathname = `/${name}`
  return next.href
}
