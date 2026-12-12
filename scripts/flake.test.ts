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
import { test } from 'node:test'

test('a green diagnostic rerun keeps the first failure and no private text', (t) => {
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
  writeFileSync(
    `${engine}/test/runs/leases.test.ts`,
    `import { test, expect } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
test('private-name', () => {
  if (!existsSync('ran')) {
    writeFileSync('ran', '')
    expect(500, 'private-message').toBe(0)
  }
})`,
  )
  writeFileSync(
    `${engine}/test/runs/steering.test.ts`,
    `import { test } from 'vitest'\ntest('other', () => {})`,
  )
  const result = spawnSync(
    process.execPath,
    [resolve('scripts/flake.ts'), '731'],
    { cwd, encoding: 'utf8' },
  )
  assert.equal(result.status, 1, result.stderr)
  const evidence = readFileSync(
    `${cwd}/${result.stdout.split('\n')[0]}`,
    'utf8',
  )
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
  rmSync(`${engine}/test/runs/steering.test.ts`)
  const partial = spawnSync(
    process.execPath,
    [resolve('scripts/flake.ts'), '731'],
    { cwd, encoding: 'utf8' },
  )
  assert.equal(partial.status, 1, partial.stdout)
})
