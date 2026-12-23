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

function checkout(t: TestContext, tiers = false) {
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
  if (tiers) {
    put(
      'vitest.config.ts',
      `export default { test: { projects: [
        { test: { name: 'database', include: ['test/**/*.test.ts'], exclude: ['test/pure.test.ts'] } },
        { test: { name: 'pure', include: ['test/pure.test.ts'] } }
      ] } }`,
    )
    put(
      'test/pure.test.ts',
      `import { test } from 'vitest'; test('pure', () => {})`,
    )
    put(
      'test/mixed.test.ts',
      `import { describe, test } from 'vitest'
test('transaction', () => {})
describe('outer', () => describe('inner', () => test('parser', () => {})))`,
    )
    const families = [
      { tier: 'mandatory', cases: ['mixed.test.ts > transaction'] },
      {
        tier: 'affected',
        cases: [
          'use.test.ts > unchanged',
          'mixed.test.ts > outer > inner > parser',
        ],
      },
      {
        tier: 'scheduled',
        cases: ['other.test.ts > first', 'other.test.ts > second'],
      },
    ]
    put(
      '../../scripts/database-inventory.json',
      JSON.stringify(
        families.map((family) => ({
          ...family,
          reason: 'fixture',
          fault: 'wrong value',
        })),
      ),
    )
  }
  const env = { ...process.env }
  for (const name of Object.keys(env))
    if (name.startsWith('GIT_')) delete env[name]
  const git = (...args: string[]) =>
    /* external deadline: stop a stalled Git command during checkout setup */
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    }).trim()
  git('init', '-q')
  writeFileSync(`${cwd}/.gitignore`, 'node_modules\n.amp/\n')
  git('add', '.')
  const base = git('write-tree')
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
  return { put, run, env, cwd, git }
}

test('pre-install selection keeps transitive, mandatory and media checks on a mixed edit', (t) => {
  const { cwd, git, put, env } = checkout(t, true)
  rmSync(`${cwd}/packages/engine/node_modules`)
  git('config', 'user.name', 'alice')
  git('config', 'user.email', 'alice@example.org')
  put('test/guards/source.test.ts', '')
  git('add', '.')
  const base = git('commit-tree', git('write-tree'), '-m', 'base')
  put('src/value.ts', 'export const value = 2')
  put('../../README.md', 'new value')
  git('add', '.')
  const tree = git('write-tree')
  const head = git('commit-tree', tree, '-p', base, '-m', 'edit')
  const merge = git('commit-tree', tree, '-p', base, '-p', head, '-m', 'merge')
  git('update-ref', 'HEAD', merge)
  const inventory = {
    revision: base,
    database: { complete: true },
    cases: [
      'pure: test/guards/source.test.ts > guard',
      'pure: test/pure.test.ts > pure',
      'database: test/mixed.test.ts > transaction',
      'database: test/mixed.test.ts > outer > inner > parser',
      'database: test/use.test.ts > unchanged',
      'database: test/other.test.ts > first',
      'database: test/other.test.ts > second',
    ],
  }
  function select(changes = {}, input: unknown = inventory) {
    const result = /* external deadline: stop a hung selector */ spawnSync(
      process.execPath,
      [resolve('scripts/ci-selection.ts')],
      {
        cwd,
        timeout: 30_000,
        encoding: 'utf8',
        input: JSON.stringify(input),
        env: {
          ...env,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_RUN_ATTEMPT: '1',
          BASE: base,
          HEAD_SHA: head,
          GITHUB_SHA: merge,
          TREE: tree,
          FORCED: 'false',
          ...changes,
        },
      },
    )
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  function preview(changes = {}, input = inventory) {
    const result = select(changes, input)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const plan = preview()
  assert.deepEqual(plan.broaden, [])
  assert.deepEqual(plan.selected, [
    'test/guards/source.test.ts',
    'test/mixed.test.ts',
    'test/other.test.ts',
    'test/use.test.ts',
  ])
  assert.deepEqual(plan.excluded, ['test/pure.test.ts'])
  assert.deepEqual(plan.mandatory, ['static', 'repository', 'smoke', 'crash'])
  assert.deepEqual(plan.extended.names, ['issue', 'questions', 'restart'])
  assert.equal(plan.early, 'run subset')
  const forced = preview({ FORCED: 'true' })
  assert.equal(forced.extended.reason, 'test:extended')
  assert.ok(forced.extended.names.includes('publication'))

  const deferred = preview(
    {},
    { ...inventory, cases: inventory.cases.slice(1) },
  )
  assert.deepEqual(
    deferred.selected,
    [...plan.selected, ...plan.excluded].sort(),
  )
  assert.equal(deferred.early, 'defer to full projects')
  assert.equal(deferred.required, 'pnpm check')
  assert.equal(deferred.advisory, true)
  assert.ok(!('outcome' in deferred))
  assert.deepEqual(deferred.extended.names, forced.extended.names)
  const main = preview({ GITHUB_EVENT_NAME: 'push', HEAD_SHA: merge })
  assert.deepEqual(main.selected, deferred.selected)
  assert.deepEqual(main.extended.names, forced.extended.names)

  for (const stale of [
    { BASE: head },
    { HEAD_SHA: base },
    { TREE: git('rev-parse', `${base}^{tree}`) },
    { GITHUB_RUN_ATTEMPT: '2' },
  ]) {
    const refused = select(stale, null)
    assert.notEqual(refused.status, 0)
    assert.equal(refused.stdout, '')
  }

  put(
    'src/value.ts',
    `import { createRequire } from 'node:module'
export const value = createRequire(import.meta.url)(process.argv[2])`,
  )
  git('add', '.')
  const dynamic = git('write-tree')
  const edit = git('commit-tree', dynamic, '-p', base, '-m', 'dynamic load')
  const integration = git(
    'commit-tree',
    dynamic,
    '-p',
    base,
    '-p',
    edit,
    '-m',
    'merge',
  )
  git('update-ref', 'HEAD', integration)
  const unknown = preview({
    TREE: dynamic,
    HEAD_SHA: edit,
    GITHUB_SHA: integration,
  })
  assert.deepEqual(unknown.selected, deferred.selected)
  assert.deepEqual(unknown.extended.names, forced.extended.names)
})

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

test('database shadow keeps pure, mandatory and affected files and rejects every lost detection', (t) => {
  const { put, run } = checkout(t, true)
  put('src/value.ts', 'export const value = 2')
  const result = run('--database-tiers')
  assert.equal(result.status, 1)
  assert.equal(result.result, 'rejected')
  assert.deepEqual(result.changed, ['packages/engine/src/value.ts'])
  assert.deepEqual(result.broaden, [])
  assert.equal(result.paths['test/pure.test.ts'], undefined)
  assert.equal(result.reasons['test/pure.test.ts'], 'pure')
  assert.deepEqual(result.selected, [
    'test/mixed.test.ts',
    'test/pure.test.ts',
    'test/use.test.ts',
  ])
  assert.deepEqual(result.deferred, ['test/other.test.ts'])
  assert.deepEqual(result.misses.sort(), [
    'test/other.test.ts#first',
    'test/other.test.ts#second',
  ])
  assert.deepEqual(result.selectedRun.failures, ['test/use.test.ts#unchanged'])
  assert.equal(result.selectedRun.cases, 4)
  assert.equal(result.completeRun.cases, 6)
  assert.equal(result.savedMs, result.completeRun.ms - result.selectedRun.ms)
  assert.equal(result.workMs, result.completeRun.ms + result.selectedRun.ms)
})

test('database shadow never narrows shared, unknown or absent impact', (t) => {
  for (const file of ['', 'test/helpers/shared.ts', 'unknown']) {
    const { put, run } = checkout(t, true)
    if (file) put(file, `export { value } from '../../src/value.ts'\n`)
    const result = run('--database-tiers')
    assert.deepEqual(result.deferred, [])
    assert.ok(result.broaden.length)
    assert.equal(result.selectedRun.cases, 6)
    assert.equal(result.completeRun.cases, 6)
    assert.equal(result.status, file ? 0 : 1)
  }
})

test('database shadow keeps scheduled dependents of shared support outside helpers', (t) => {
  const { put, run } = checkout(t, true)
  put('test/cli/media.ts', 'export const names = ["first", "second"]')
  put(
    'test/other.test.ts',
    `import { test } from 'vitest'
import { names } from './cli/media.ts'
for (const name of names) test(name, () => {})`,
  )
  const result = run('--database-tiers')
  assert.equal(result.status, 0)
  assert.deepEqual(result.deferred, [])
  assert.match(result.broaden.join(' '), /test\/cli\/media.ts/)
  assert.equal(result.selectedRun.cases, 6)
})

test('database shadow defers scheduled files even with a path and affected files without one', (t) => {
  const { put, run } = checkout(t, true)
  put(
    'test/other.test.ts',
    `import { test } from 'vitest'
test('first', () => {})
test('second', () => { throw new Error() })`,
  )
  const result = run('--database-tiers')
  assert.equal(result.result, 'rejected')
  assert.deepEqual(result.paths['test/other.test.ts'], ['test/other.test.ts'])
  assert.equal(result.paths['test/use.test.ts'], undefined)
  assert.deepEqual(result.reasons, {
    'test/mixed.test.ts': 'mandatory',
    'test/other.test.ts': 'scheduled',
    'test/pure.test.ts': 'pure',
    'test/use.test.ts': 'no import path',
  })
  assert.deepEqual(result.misses, ['test/other.test.ts#second'])
})

test('database shadow reports nested hook failures alongside a shared assertion failure', (t) => {
  const { put, run } = checkout(t, true)
  put(
    'test/mixed.test.ts',
    `import { afterAll, describe, test } from 'vitest'
test('transaction', () => { throw new Error() })
describe('outer', () => describe('inner', () => {
  afterAll(() => {
    if (process.env.NIGEL_AFFECTED_RESULTS.endsWith('complete.json')) throw new Error()
  })
  test('parser', () => {})
}))`,
  )
  const result = run('--database-tiers')
  assert.equal(result.review.complete, true)
  assert.deepEqual(result.selectedRun.failures, [
    'test/mixed.test.ts#transaction',
  ])
  assert.equal(result.misses.length, 1)
  assert.match(result.misses[0], /^test\/mixed.test.ts#suite:.*outer > inner$/)
  assert.equal(result.completeRun.incomplete, true)
  assert.equal(result.savedMs, null)
  assert.equal(result.result, 'rejected')
})

test('database shadow refuses candidate-only inventory drift after a complete control', (t) => {
  const { put, run } = checkout(t, true)
  put(
    'test/use.test.ts',
    `import { test } from 'vitest'
test('unchanged', () => {})
if (process.env.NIGEL_AFFECTED_RESULTS.endsWith('selected.json')) test('extra', () => {})`,
  )
  const result = run('--database-tiers')
  assert.equal(result.review.complete, true)
  assert.equal(result.status, 1)
  assert.equal(result.result, 'inconclusive')
  assert.equal(result.savedMs, null)
  assert.deepEqual(result.differences.unexpected, ['test/use.test.ts#extra'])
})

test('database shadow distinguishes pure failures renamed in the same position', (t) => {
  const { put, run } = checkout(t, true)
  put(
    'test/pure.test.ts',
    `import { describe, test } from 'vitest'
const full = process.env.NIGEL_AFFECTED_RESULTS.endsWith('complete.json')
describe(full ? 'before' : 'after', () => test('value', () => { throw new Error() }))`,
  )
  const result = run('--database-tiers')
  assert.equal(result.result, 'rejected')
  assert.equal(result.savedMs, null)
  assert.deepEqual(result.differences.missing, result.misses)
  assert.equal(result.misses.length, 1)
  assert.match(result.misses[0], /before > value$/)
  assert.equal(result.differences.unexpected.length, 1)
  assert.match(result.differences.unexpected[0], /after > value$/)
  const legacy = run('--compare')
  assert.deepEqual(legacy.misses, [])
  assert.match(
    legacy.completeRun.failures[0],
    /^test\/pure.test.ts#-?\d+(_\d+)+$/,
  )
})

test('an unreadable review or a new database case forces full runs without claiming savings', (t) => {
  for (const invalid of [true, false]) {
    const { put, run } = checkout(t, true)
    if (invalid) put('../../scripts/database-inventory.json', '{')
    else
      put(
        'test/new.test.ts',
        `import { test } from 'vitest'; test('new', () => {})`,
      )
    const result = run('--database-tiers')
    assert.equal(result.status, 1)
    assert.equal(result.result, 'inconclusive')
    assert.deepEqual(result.deferred, [])
    assert.equal(result.savedMs, null)
    assert.equal(result.selectedRun.cases, invalid ? 6 : 7)
    assert.equal(result.completeRun.cases, invalid ? 6 : 7)
    if (!invalid) assert.deepEqual(result.review.added, ['new.test.ts > new'])
  }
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
