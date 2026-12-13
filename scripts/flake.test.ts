import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

function campaign(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync('.amp/in/orb-backup/flake-')
  t.after(() => rmSync(cwd, { recursive: true }))
  const engine = `${cwd}/packages/engine`
  mkdirSync(`${engine}/test/runs`, { recursive: true })
  symlinkSync(
    resolve('packages/engine/node_modules'),
    `${engine}/node_modules`,
    'junction',
  )
  const leases = `${engine}/test/runs/leases.test.ts`
  const steering = `${engine}/test/runs/steering.test.ts`
  writeFileSync(
    `${engine}/vitest.config.ts`,
    `export default { test: { tags: [{ name: 'tied-time' }] } }`,
  )
  const fixture = `import { test } from 'vitest'
test('other', () => {})
test('tie', { tags: ['tied-time'] }, () => {})`
  writeFileSync(steering, fixture)
  const runFlake = (expected: number) => {
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/flake.ts'), '731'],
      {
        cwd,
        encoding: 'utf8',
      },
    )
    assert.equal(result.status, expected, result.stderr)
    return readFileSync(`${cwd}/${result.stdout.split('\n')[0]}`, 'utf8')
  }
  return { leases, steering, fixture, runFlake }
}

test('a successful comparison varies one setting at a time and replays the shuffled cases', (t) => {
  const { leases, runFlake } = campaign(t)
  writeFileSync(
    leases,
    `import { test } from 'vitest'
for (let i = 0; i < 8; i++) test(String(i), () => {})`,
  )
  function compare() {
    const settings = []
    const orders: string[][] = []
    for (const line of runFlake(0).trim().split('\n')) {
      const r = JSON.parse(line)
      if (r.event === 'start') {
        settings.push([r.seed, r.workers, r.shuffle])
        orders.push([])
      }
      if (r.event === 'case' && r.file === 'test/runs/leases.test.ts')
        orders.at(-1)?.push(r.id)
    }
    assert.deepEqual(settings, [
      [731, 1, false],
      [731, 1, true],
      [731, 2, false],
    ])
    assert.deepEqual(
      orders.map((order) => order.length),
      [8, 8, 8],
    )
    assert.notDeepEqual(orders[1], orders[0])
    assert.deepEqual(orders[2], orders[0])
    return orders[1]
  }
  assert.deepEqual(compare(), compare())
})

test('a green diagnostic rerun keeps the first failure and no private text', (t) => {
  const { leases, steering, fixture, runFlake } = campaign(t)
  writeFileSync(
    leases,
    `import { test, expect } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
test('private-name', () => {
  if (!existsSync('ran')) {
    writeFileSync('ran', '')
    expect(500, 'private-message').toBe(0)
  }
})`,
  )
  const evidence = runFlake(1)
  assert.doesNotMatch(evidence, /private-|orb-backup/)
  const records = evidence
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    records
      .filter((r) => r.event === 'start')
      .map((r) => [r.seed, r.workers, r.shuffle]),
    [
      [731, 1, false],
      [731, 1, false],
    ],
  )
  assert.deepEqual(
    records.filter((r) => r.event === 'exit').map((r) => r.status),
    [1, 0],
  )
  assert.ok(
    records.some(
      (r) =>
        r.state === 'failed' &&
        r.file === 'test/runs/leases.test.ts' &&
        r.line === 3,
    ),
    evidence,
  )
  assert.deepEqual(records.find((r) => r.state === 'failed').errors, [
    { assertion: true, actual: 500, expected: 0 },
  ])
  writeFileSync(steering, `throw new Error('private-collection')`)
  const log = runFlake(1)
  assert.doesNotMatch(log, /private-collection/)
  assert.match(log, /"file":"test\/runs\/steering.test.ts","moduleErrors":1/)
  writeFileSync(steering, fixture.replace("test('tie", "test.skip('tie"))
  runFlake(1)
})
