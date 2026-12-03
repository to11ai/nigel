import { expect, inject, test } from 'vitest'
import { connect } from '../../src/store/db.ts'
import { testDb, testDbs } from '../helpers/db.ts'

test('a test database answers a query', async () => {
  const db = await testDb()
  const [row] = await db`select 1 as one`
  expect(row?.one).toBe(1)
})

test('two test databases are separate', async () => {
  const a = await testDbs()
  const b = await testDbs()
  await a.owner`create table only_in_a (x int)`
  const [row] = await b.db`select to_regclass('only_in_a') as t`
  expect(row?.t).toBeNull()
})

test('the two connections have the two roles of the database', async () => {
  const { db, owner } = await testDbs()
  expect((await db`select current_user as u`)[0]?.u).toBe('nigel_app')
  expect((await owner`select current_user as u`)[0]?.u).toBe('nigel_owner')
  // the role of the control plane changes no table
  await expect(db`create table not_allowed (x int)`).rejects.toThrow()
})

test('the test server takes no password that the library would use', async () => {
  // embedded-postgres starts a server with this user and this password
  // unless it is told otherwise.
  const url = new URL(inject('pgOwnerUrl'))
  url.username = 'postgres'
  url.password = 'password'
  const db = connect(url.href)
  try {
    // 28P01 is invalid_password: the server answered and refused the login.
    await expect(db`select 1`).rejects.toMatchObject({ code: '28P01' })
  } finally {
    await db.end()
  }
})
