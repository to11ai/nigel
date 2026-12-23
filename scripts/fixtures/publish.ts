import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import type { TestFile } from './pure-results.ts'

// Why resolve here: the isolated checkout links the engine's frozen install.
const pg = createRequire(import.meta.url)('pg')
const [, , setup, workspace, input, ...editions] = process.argv
assert(setup && workspace && input)
const { startServer } = await import(setup)
const selected: TestFile['work'] = JSON.parse(input)
const server = await startServer({ directory: workspace })
const connect = () => new pg.Client({ connectionString: server.address })
let db = connect()
const insert = (id: number) =>
  db.query('insert into published values ($1) on conflict do nothing', [id])

async function journey(injections: number[], drop?: number) {
  await db.query('truncate published')
  const commits: string[] = []
  for (const edition of ['draft', 'final']) {
    const id = commits.length + 1
    await insert(id)
    commits.push(edition)
    if (drop === id) {
      // Why replay the write: the replacement did not see the commit reply.
      await db.end()
      db = connect()
      await db.connect()
      await insert(id)
      injections.push(id)
    }
  }
  const published = await db.query('select id from published order by id')
  assert.deepEqual(published.rows, [{ id: 1 }, { id: 2 }])
  return commits
}

async function publish(): Promise<TestFile['work']> {
  const { rows } = await db.query('show server_version')
  const postgres = rows[0].server_version
  await db.query(readFileSync('migration.sql', 'utf8'))
  if (selected.layer === 'acceptance') {
    assert.equal(editions.length, selected.scenarios.length)
    const scenarios = []
    for (const [index, scenario] of selected.scenarios.entries()) {
      const id = Number(editions[index])
      assert(scenario === 'draft' || scenario === 'final')
      assert.equal(id, { draft: 1, final: 2 }[scenario])
      await db.query('insert into published values ($1)', [id])
      scenarios.push(scenario)
    }
    return { layer: 'acceptance', postgres, scenarios }
  }
  if (selected.layer === 'crash') {
    const injections: number[] = []
    const control = await journey(injections)
    for (const point of selected.injections) {
      assert.deepEqual(await journey(injections, point), control)
    }
    assert.deepEqual(injections, selected.injections)
    return { layer: 'crash', postgres, control, injections }
  }
  assert.equal(selected.layer, 'database')
  await insert(1)
  await insert(1)
  const published = await db.query('select id from published')
  assert.deepEqual(published.rows, [{ id: 1 }])
  return { layer: 'database', postgres }
}

try {
  await db.connect()
  const work = await publish()
  console.log(
    JSON.stringify({
      file: basename(import.meta.filename),
      passed: true,
      cases: [{ name: 'publish', status: 'passed' }],
      work,
    }),
  )
} catch (error) {
  if (!(error instanceof assert.AssertionError)) throw error
  console.log(JSON.stringify({ passed: false }))
  process.exitCode = 1
} finally {
  await db.end()
  await server.stop()
}
