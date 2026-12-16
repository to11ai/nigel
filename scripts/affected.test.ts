import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

function checkout(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync('.amp/in/orb-backup/affected-')
  t.after(() => rmSync(cwd, { recursive: true }))
  function put(file: string, text: string) {
    const path = `${cwd}/packages/engine/${file}`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  put('src/value.ts', 'export const value = 1')
  put('test/helpers/shared.ts', `export { value } from '../../src/value.ts'`)
  put(
    'test/use.test.ts',
    `import { test, expect } from 'vitest'
import { value } from './helpers/shared.ts'
test('unchanged', () => expect(value).toBe(1))`,
  )
  put(
    'test/other.test.ts',
    `import { test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
for (const name of ['first', 'second']) test(name, () => {
  expect(readFileSync('src/value.ts', 'utf8')).toContain('= 1')
})`,
  )
  const env = { ...process.env }
  for (const name of Object.keys(env))
    if (name.startsWith('GIT_')) delete env[name]
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env })
  git('init', '-q')
  writeFileSync(`${cwd}/.gitignore`, 'node_modules\n.amp/\n')
  git('add', '.')
  const base = git('write-tree').toString().trim()
  symlinkSync(
    resolve('packages/engine/node_modules'),
    `${cwd}/packages/engine/node_modules`,
    'junction',
  )
  function run(...args: string[]) {
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/affected.ts'), base, ...args],
      { cwd, encoding: 'utf8', env: { ...env, GIT_DIR: 'absent/.git' } },
    )
    assert.ok(result.stdout, result.stderr)
    return { status: result.status, ...JSON.parse(result.stdout) }
  }
  return { put, run, env }
}

test('an edit reaches an unchanged test through a shared re-export', (t) => {
  const { put, run } = checkout(t)
  put('src/value.ts', 'export const value = 2')
  const report = run()
  assert.equal(report.status, 0)
  assert.deepEqual(report.selected, ['test/use.test.ts'])
  assert.deepEqual(report.paths['test/use.test.ts'], [
    'src/value.ts',
    'test/helpers/shared.ts',
    'test/use.test.ts',
  ])
})

test('early feedback catches a selected failure without repeating full runs', (t) => {
  const { put, run } = checkout(t)
  put('src/value.ts', 'export const value = 2')
  assert.deepEqual(run('--early'), {
    status: 1,
    selected: 1,
    total: 2,
    result: 'failed',
  })
  put('vitest.config.ts', '')
  assert.deepEqual(run('--early'), {
    status: 0,
    selected: 2,
    total: 2,
    result: 'covered by full projects',
  })
})

test('shared inputs widen the selection and no edit gives no green verdict', (t) => {
  const { put, run } = checkout(t)
  const empty = run()
  assert.equal(empty.status, 1)
  assert.equal(empty.empty, true)
  for (const file of [
    'test/fixtures/input.yml',
    'schemas/events/event.json',
    'src/store/migrations/change.sql',
    'vitest.config.ts',
  ]) {
    put(file, '')
    const result = run()
    assert.deepEqual(result.selected, [
      'test/other.test.ts',
      'test/use.test.ts',
    ])
    assert.ok(result.broaden.some((reason: string) => reason.endsWith(file)))
  }
})

test('an indirect dynamic import makes even a partial match uncertain', (t) => {
  const { put, run } = checkout(t)
  put(
    'test/runtime.test.ts',
    `const path = '../src/value.ts'; await import(path)`,
  )
  put('src/value.ts', 'export const value = 2')
  const result = run()
  assert.ok(result.selected.includes('test/other.test.ts'))
  assert.match(result.broaden.join(' '), /dynamic import/i)
})

test('both runs catch the dependent and the complete run exposes every missed failure', (t) => {
  const { put, run } = checkout(t)
  put('src/value.ts', 'export const value = 2')
  const result = run('--compare')
  assert.equal(result.status, 1)
  assert.equal(result.selectedRun.failures.length, 1)
  assert.equal(result.completeRun.failures.length, 3)
  assert.equal(result.misses.length, 2)
  assert.equal(result.savedMs, result.completeRun.ms - result.selectedRun.ms)
})

test('a contributor database excludes only the embedded server suite', (t) => {
  const { put, run, env } = checkout(t)
  env.NIGEL_TEST_DATABASE_URL = 'local'
  put(
    'test/store/database.test.ts',
    `import { describe, test } from 'vitest'
test('always', () => {})
describe.skipIf(Boolean(process.env.NIGEL_TEST_DATABASE_URL))('the test server', () => {
  test('embedded', () => {})
})`,
  )
  const result = run('--compare')
  assert.equal(result.status, 0)
  assert.equal(result.completeRun.cases, 4)
  assert.equal(result.completeRun.excluded.length, 1)
  assert.deepEqual(result.selectedRun.excluded, result.completeRun.excluded)
  assert.equal(typeof result.savedMs, 'number')

  put(
    'test/store/database.test.ts',
    `import { test } from 'vitest'
test('always', () => {})
test.skip('unrelated', () => {})`,
  )
  const unexpected = run('--compare')
  assert.equal(unexpected.status, 1)
  assert.deepEqual(unexpected.completeRun.excluded, [])
  assert.equal(unexpected.savedMs, null)
})

test('a clean selection cannot hide a missing file in an otherwise green run', (t) => {
  const { put, run } = checkout(t)
  put(
    'vitest.config.ts',
    `export default {test: {include: ['test/use.test.ts']}}`,
  )
  const result = run('--compare')
  assert.equal(result.completeRun.status, 0)
  assert.deepEqual(result.completeRun.missing, ['test/other.test.ts'])
  assert.equal(result.savedMs, null)
  assert.equal(result.status, 1)
})
