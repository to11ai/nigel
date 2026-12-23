import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { relative, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { type PureFile, pureResults } from './fixtures/pure-results.ts'
import { fakeTaskCache } from './fixtures/task-cache.ts'

const file = 'elapsed.test.mjs'
const files = {
  [file]: `import { test, expect } from 'vitest'
    import { readFileSync } from 'node:fs'
    import { elapsed } from './elapsed.mjs'
    const examples = JSON.parse(readFileSync('examples.json', 'utf8'))
    for (const name of JSON.parse(process.env.SELECTION)) {
      test(name, () => expect(elapsed(examples[name])).toBe(examples[name] * 1000))
    }`,
  'elapsed.mjs': `import { scale } from './units.mjs'
    export const elapsed = value => value * scale * Number(process.env.RATE)`,
  'units.mjs': 'export const scale = 1000',
  'examples.json': '{"second":1,"pair":2,"minute":60}',
  'vitest.config.mjs': `export default { test: { name: 'pure', reporters: [['json', { stdout: true }]] } }`,
  'pnpm-lock.yaml': readFileSync('pnpm-lock.yaml', 'utf8'),
}

function checkouts(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const root = mkdtempSync(resolve('.amp/in/orb-backup/pure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = resolve(root, 'first')
  const second = resolve(root, 'second')
  const git = (...args: string[]) =>
    /* external deadline: stop a stalled Git process during checkout setup */
    execFileSync('git', args, {
      cwd: first,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      timeout: 10000,
    })
  mkdirSync(resolve(first, 'suite'), { recursive: true })
  git('init', '-q')
  for (const [path, text] of Object.entries(files))
    writeFileSync(resolve(first, 'suite', path), text)
  git('add', '.')
  git(
    '-c',
    'user.name=alice',
    '-c',
    'user.email=alice@example.org',
    'commit',
    '-qm',
    'examples',
  )
  git('clone', '-q', '--no-local', '.', second)
  for (const cwd of [first, second])
    symlinkSync(
      resolve('packages/engine/node_modules'),
      resolve(cwd, 'node_modules'),
      'junction',
    )
  return { first: resolve(first, 'suite'), second: resolve(second, 'suite') }
}

const task = {
  purpose: 'ordinary',
  file,
  cases: ['second', 'pair'],
  env: { RATE: '1' },
  platform: `${process.platform}-${process.arch}`,
  runtime: process.version,
} as const

function execute(cwd: string, selected: PureFile) {
  const child =
    /* external deadline: stop a stalled Vitest process before accepting its report */
    spawnSync(
      process.execPath,
      [
        '../node_modules/vitest/vitest.mjs',
        'run',
        selected.file,
        '--project',
        'pure',
        '--no-cache',
        '--configLoader',
        'native',
      ],
      {
        cwd,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...selected.env, SELECTION: JSON.stringify(selected.cases) },
      },
    )
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  assert.notEqual(child.status, null)
  assert(child.stdout, child.stderr)
  const report = JSON.parse(child.stdout)
  assert.equal(report.testResults.length, 1)
  const [result] = report.testResults
  return {
    exit: child.status,
    file: relative(cwd, result.name),
    passed: report.success && result.status === 'passed',
    cases: result.assertionResults.map(
      (row: { fullName: string; status: string }) => ({
        name: row.fullName,
        status: row.status,
      }),
    ),
  }
}

function cache() {
  const repository = 'acme/api'
  const { workflow, remote } = fakeTaskCache(repository, [])
  const writer = workflow({ event: 'push', repository, ref: 'refs/heads/main' })
  const reader = workflow({
    event: 'pull_request',
    repository,
    headRepository: repository,
    ref: 'refs/pull/7/merge',
    base: 'release',
  })
  return {
    remote,
    writer,
    reader,
    run: pureResults(remote, files),
  }
}

test('an isolated checkout reuses a complete pure file across an unrelated edit', (t) => {
  const { first, second } = checkouts(t)
  const { run, writer, reader } = cache()
  const fresh = run(writer, first, task, execute)
  assert.equal(fresh.cache, 'miss')
  assert.equal(fresh.result.passed, true)
  const unexpected = () => assert.fail('executed on a hit')
  const hit = { cache: 'hit', result: fresh.result }
  assert.deepEqual(run(reader, second, task, unexpected), hit)
  writeFileSync(resolve(second, '../README.md'), 'unrelated')
  assert.deepEqual(run(reader, second, task, unexpected), hit)
  const moved = resolve(second, '../../moved')
  renameSync(second, moved)
  symlinkSync(moved, second, 'junction')
  assert.deepEqual(
    run(reader, second, task, () => failed),
    {
      cache: 'disabled',
      result: failed,
    },
  )
})

test('each changed execution input runs fresh and a transitive fault reaches Vitest', (t) => {
  const { first, second } = checkouts(t)
  const { run, writer, reader } = cache()
  const { result } = run(writer, first, task, execute)
  assert.equal(result.passed, true)
  for (const [path, text] of Object.entries(files)) {
    const fault = path === 'units.mjs'
    const changed = fault ? 'export const scale = 100' : `${text}\n`
    writeFileSync(resolve(second, path), changed)
    const fresh = run(reader, second, task, execute)
    assert.equal(fresh.cache, 'disabled', path)
    assert.equal(fresh.result.passed, !fault, path)
    writeFileSync(resolve(second, path), text)
  }
  for (const change of [
    { cases: ['second', 'minute'] },
    { env: { RATE: '2' } },
    { platform: 'other-arch' },
    { runtime: 'other-node' },
  ]) {
    const selected = { ...task, ...change }
    const fresh = run(reader, second, selected, execute)
    assert.equal(fresh.cache, 'miss')
    assert.equal(fresh.result.passed, !change.env)
    assert.deepEqual(
      fresh.result.cases.map((row) => row.name),
      selected.cases,
    )
  }
})

const secondCase = { name: 'second', status: 'passed' }
const pair = { name: 'pair', status: 'passed' }
const pass = { exit: 0, file, passed: true, cases: [secondCase, pair] }
const failed = { ...pass, exit: 1, passed: false }

test('a failing, incomplete or mismatched execution cannot supply a later pass', (t) => {
  const { first, second } = checkouts(t)
  const { writer, reader, run, remote } = cache()
  const upload = t.mock.method(remote, 'upload')
  for (const result of [
    { ...pass, exit: 1 },
    { ...pass, passed: false },
    { ...pass, file: 'another.test.mjs' },
    { ...pass, cases: [secondCase] },
    { ...pass, cases: [secondCase, secondCase] },
    { ...pass, cases: [secondCase, { ...pair, status: 'skipped' }] },
    { ...pass, cases: [secondCase, { ...pair, status: 'failed' }] },
  ]) {
    assert.deepEqual(run(writer, first, task, () => result).result, result)
    assert.deepEqual(run(reader, second, task, () => failed).result, failed)
  }
  assert.equal(upload.mock.callCount(), 0)
})

test('neither changed bytes nor a new upload of identical bytes proves execution', (t) => {
  const { first, second } = checkouts(t)
  const { writer, reader, run, remote } = cache()
  const upload = t.mock.method(remote, 'upload')
  run(writer, first, task, () => pass)
  const call = upload.mock.calls[0]
  assert(call)
  const [, key, bytes] = call.arguments
  t.mock.method(remote, 'download', () => `${bytes} `, { times: 1 })
  assert.deepEqual(run(reader, second, task, () => failed).result, failed)
  remote.upload(writer, key, bytes)
  assert.deepEqual(run(reader, second, task, () => failed).result, failed)
})

test('fresh purposes and uncertain inputs neither read nor populate the cache', (t) => {
  const { first, second } = checkouts(t)
  const { writer, run, remote } = cache()
  const lookup = t.mock.method(remote, 'lookup')
  const upload = t.mock.method(remote, 'upload')
  const fresh = { cache: 'disabled', result: pass }
  for (const change of [
    { purpose: 'benchmark' },
    { purpose: 'control' },
    { purpose: 'audit' },
    { purpose: 'flake' },
    { cases: [] },
    { cases: ['pair', 'pair'] },
    { runtime: '' },
    { platform: '' },
  ] as const) {
    assert.deepEqual(
      run(writer, first, { ...task, ...change }, () => pass),
      fresh,
    )
  }
  const path = resolve(first, 'examples.json')
  rmSync(path)
  assert.deepEqual(
    run(writer, first, task, () => pass),
    fresh,
  )
  symlinkSync(resolve(second, 'examples.json'), path)
  assert.deepEqual(
    run(writer, first, task, () => pass),
    fresh,
  )
  assert.equal(lookup.mock.callCount(), 0)
  assert.equal(upload.mock.callCount(), 0)
})

test('an edit during execution or download invalidates the previous inputs', (t) => {
  const { first, second } = checkouts(t)
  const { writer, reader, run, remote } = cache()
  run(writer, first, task, () => {
    writeFileSync(resolve(first, 'examples.json'), '{}')
    return pass
  })
  assert.deepEqual(run(reader, second, task, () => failed).result, failed)
  run(writer, second, task, () => pass)
  const { download } = remote
  t.mock.method(remote, 'download', (credential: unknown, id: number) => {
    writeFileSync(resolve(second, 'examples.json'), '{}')
    return download(credential, id)
  })
  assert.deepEqual(run(reader, second, task, () => failed).result, failed)
})

test('an unreviewed dependency cannot introduce a read outside the observed files', (t) => {
  const { first, second } = checkouts(t)
  const { writer, reader, run } = cache()
  for (const cwd of [first, second]) {
    writeFileSync(
      resolve(cwd, 'units.mjs'),
      `import { readFileSync } from 'node:fs'
      export const scale = Number(readFileSync('../rate', 'utf8'))`,
    )
  }
  writeFileSync(resolve(first, '../rate'), '1000')
  writeFileSync(resolve(second, '../rate'), '10')
  assert.equal(run(writer, first, task, execute).result.passed, true)
  assert.equal(run(reader, second, task, execute).result.passed, false)
})
