import { aroundAll, beforeAll, expect, inject, test } from 'vitest'
import { connect, type Db } from '../../src/store/db.ts'
import { testDb, testDbs } from '../helpers/db.ts'

async function databaseOf(db: Db): Promise<string> {
  const [row] = await db`select current_database() as name`
  return row?.name
}

async function databaseExists(name: string): Promise<boolean> {
  const server = connect(inject('pgOwnerUrl'))
  try {
    const rows = await server`select 1 from pg_database where datname = ${name}`
    return rows.length === 1
  } finally {
    await server.end()
  }
}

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
  // Both are in the fresh database and not in the one the server came with.
  const name = await databaseOf(owner)
  expect(name).toMatch(/^t_[0-9a-f]{12}$/)
  expect(await databaseOf(db)).toBe(name)
  // The role of the control plane changes no table. 42501 is
  // insufficient_privilege.
  await expect(db`create table not_allowed (x int)`).rejects.toMatchObject({
    code: '42501',
  })
})

// A server that NIGEL_TEST_DATABASE_URL names decides its own logins.
test.skipIf(Boolean(process.env.NIGEL_TEST_DATABASE_URL))(
  'the test server takes no password that the library would use',
  async () => {
    // embedded-postgres starts a server with the user `postgres` and the
    // password `password` unless it is told otherwise.
    const logins: [user: string, password: string][] = [
      ['postgres', 'password'],
      ['nigel_owner', 'password'],
      ['nigel_app', 'password'],
      ['nigel_app', ''],
    ]
    for (const [user, password] of logins) {
      const url = new URL(inject('pgOwnerUrl'))
      url.username = user
      url.password = password
      const db = connect(url.href)
      try {
        // 28P01 is invalid_password: the server answered and refused the
        // login.
        await expect(
          db`select 1`,
          `${user} with the password '${password}'`,
        ).rejects.toMatchObject({ code: '28P01' })
      } finally {
        await db.end()
      }
    }
  },
)

// The two tests below belong together: the second looks at what the first
// left behind.
let finished: string | undefined

test('a test database is there while its test runs', async () => {
  const { owner } = await testDbs()
  finished = await databaseOf(owner)
  expect(await databaseExists(finished)).toBe(true)
})

test('a test database is dropped when its test ends', async () => {
  if (finished === undefined) {
    throw new Error('this test needs the test before it')
  }
  expect(
    await databaseExists(finished),
    'the database of the test before is still there',
  ).toBe(false)
})

// A database that a hook takes belongs to no test. It lives until the file
// ends.
let shared: { db: Db; owner: Db } | undefined
let sharedName: string | undefined

beforeAll(async () => {
  shared = await testDbs()
  sharedName = await databaseOf(shared.owner)
})

aroundAll(async (runSuite) => {
  await runSuite()
  // Every hook of the file has run here, also the one that drops what is left.
  if (sharedName === undefined) return
  expect(
    await databaseExists(sharedName),
    'the database that beforeAll took is still there',
  ).toBe(false)
})

test('a database that a hook takes outlives the tests before this one', async () => {
  if (shared === undefined) throw new Error('beforeAll took no database')
  expect(await databaseOf(shared.db)).toBe(sharedName)
})
