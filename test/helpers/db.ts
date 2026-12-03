import { randomBytes } from 'node:crypto'
import { afterAll, inject } from 'vitest'
import { connect, type Db } from '../../src/store/db.ts'

const created: { name: string; db: Db; owner: Db }[] = []

// Why the hook is registered here and not inside testDbs(): vitest takes a
// hook only while it collects a test file, which is when the file imports
// this module. It drops a hook that a running test registers, without an
// error.
afterAll(async () => {
  if (created.length === 0) return
  const server = connect(inject('pgOwnerUrl'))
  for (const { name, db, owner } of created.splice(0)) {
    await db.end()
    await owner.end()
    await server.unsafe(`drop database ${name}`)
  }
  await server.end()
})

/**
 * A fresh database for the calling test file, dropped when the file is done.
 * `db` has the role of the control plane, `nigel_app`. `owner` has the owner
 * role, `nigel_owner`, for what the control plane itself may not do.
 */
export async function testDbs(): Promise<{ db: Db; owner: Db }> {
  // The name is hex behind a fixed prefix, so it needs no quoting.
  const name = `t_${randomBytes(6).toString('hex')}`
  const server = connect(inject('pgOwnerUrl'))
  try {
    await server.unsafe(`create database ${name}`)
  } finally {
    await server.end()
  }
  const db = connect(inDatabase(inject('pgAppUrl'), name))
  const owner = connect(inDatabase(inject('pgOwnerUrl'), name))
  created.push({ name, db, owner })
  return { db, owner }
}

export async function testDb(): Promise<Db> {
  return (await testDbs()).db
}

function inDatabase(url: string, name: string): string {
  const next = new URL(url)
  next.pathname = `/${name}`
  return next.href
}
