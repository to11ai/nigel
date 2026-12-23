import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { relative, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileResults, type TestFile } from './fixtures/pure-results.ts'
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

function checkouts(t: TestContext, suite: Record<string, string> = files) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const root = mkdtempSync(resolve('.amp/in/orb-backup/results-'))
  t.after(async () => {
    // Why sweep before removal: a killed probe cannot stop its own server.
    for (const name of readdirSync(root)) {
      if (!name.startsWith('work-')) continue
      const workspace = resolve(root, name)
      if (!readdirSync(workspace).some((file) => file !== 'edition.mjs'))
        continue
      const { removeDeadFolders } = await import(
        '../packages/engine/test/setup/database.ts'
      )
      await removeDeadFolders(workspace)
      assert(readdirSync(workspace).every((file) => file === 'edition.mjs'))
    }
    rmSync(root, { recursive: true, force: true })
  })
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
  for (const [path, text] of Object.entries(suite))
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
  work: { layer: 'pure' },
  purpose: 'ordinary',
  file,
  cases: ['second', 'pair'],
  env: { RATE: '1' },
  platform: `${process.platform}-${process.arch}`,
  runtime: process.version,
} as const

function execute(cwd: string, selected: TestFile) {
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
    work: { layer: 'pure' } as const,
  }
}

function cache(suite: Record<string, string> = files) {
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
    run: fileResults(remote, suite),
  }
}

const databaseFiles = {
  'publish.ts': readFileSync('scripts/fixtures/publish.ts', 'utf8'),
  'migration.sql': 'create table published (id int primary key)',
  'pnpm-lock.yaml': files['pnpm-lock.yaml'],
}
const postgres = JSON.parse(
  readFileSync('packages/engine/package.json', 'utf8'),
)
  .dependencies['embedded-postgres'].split('.')
  .slice(0, 2)
  .join('.')
const database = {
  ...task,
  file: 'publish.ts',
  env: {},
  cases: ['publish'],
  work: { layer: 'database', postgres },
} as const

function publish(cwd: string, selected: TestFile) {
  // Why sibling processes: killing a stalled probe must not strand the command.
  const workspace = mkdtempSync(resolve(cwd, '../../work-'))
  const editions: string[] = []
  if (selected.work.layer === 'acceptance') {
    const source = resolve(cwd, 'edition.mjs')
    const cli = resolve(workspace, 'edition.mjs')
    copyFileSync(source, cli)
    assert.deepEqual(readFileSync(cli), readFileSync(source))
    for (const scenario of selected.work.scenarios) {
      const output =
        /* external deadline: bound the installed command even if it ignores SIGTERM */
        execFileSync(process.execPath, [cli, scenario], {
          cwd,
          env: selected.env,
          encoding: 'utf8',
          timeout: 5000,
          killSignal: 'SIGKILL',
        })
      editions.push(output.trim())
    }
  }
  const child =
    /* external deadline: bound the database probe including server startup and teardown */
    spawnSync(
      process.execPath,
      [
        selected.file,
        new URL('../packages/engine/test/setup/database.ts', import.meta.url)
          .href,
        workspace,
        JSON.stringify(selected.work),
        ...editions,
      ],
      {
        cwd,
        env: selected.env,
        encoding: 'utf8',
        timeout: 15000,
        killSignal: 'SIGKILL',
      },
    )
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  assert(child.stdout, child.stderr)
  return { ...JSON.parse(child.stdout), exit: child.status }
}

function reuse(
  t: TestContext,
  suite: Record<string, string>,
  selected: TestFile,
) {
  const { first, second } = checkouts(t, suite)
  const { run, writer, reader } = cache(suite)
  const fresh = run(writer, first, selected, publish)
  assert.equal(fresh.cache, 'miss')
  assert.equal(fresh.result.passed, true)
  assert.deepEqual(
    run(reader, second, selected, () => assert.fail('executed on a hit')),
    {
      cache: 'hit',
      result: fresh.result,
    },
  )
  return { second, run, reader, writer, result: fresh.result }
}

test('a database pass requires the same PostgreSQL version and migration', (t) => {
  const { second, run, reader } = reuse(t, databaseFiles, database)
  const changed = { ...database, work: { ...database.work, postgres: '17.1' } }
  assert.equal(run(reader, second, changed, publish).cache, 'miss')
  writeFileSync(
    resolve(second, 'migration.sql'),
    'create table published (id int)',
  )
  assert.equal(run(reader, second, database, publish).result.passed, false)
})

const acceptanceFiles = {
  ...databaseFiles,
  'edition.mjs': `import { readFileSync } from 'node:fs'
    const editions = JSON.parse(readFileSync('editions.json', 'utf8'))
    console.log(editions[process.argv[2]])`,
  'editions.json': '{"draft":1,"final":2}',
}
const acceptance = {
  ...database,
  work: { layer: 'acceptance', postgres, scenarios: ['draft', 'final'] },
} as const

test('acceptance checks the selected scenarios, installed command and external fixture', (t) => {
  const { second, run, reader, writer } = reuse(t, acceptanceFiles, acceptance)
  const subset = {
    ...acceptance,
    work: { ...acceptance.work, scenarios: ['draft'] },
  }
  const fresh = run(writer, second, subset, publish)
  assert.equal(fresh.cache, 'miss')
  assert.deepEqual(fresh.result.work, subset.work)
  const other = {
    ...acceptance,
    work: { ...acceptance.work, scenarios: ['final'] },
  }
  assert.equal(run(reader, second, other, () => failed).cache, 'miss')
  for (const [path, fault] of [
    ['edition.mjs', 'console.log(1)'],
    ['editions.json', '{"draft":1,"final":3}'],
  ] as const) {
    writeFileSync(resolve(second, path), fault)
    assert.equal(
      run(reader, second, acceptance, publish).result.passed,
      false,
      path,
    )
    writeFileSync(resolve(second, path), acceptanceFiles[path])
  }
})

const crash = {
  ...database,
  work: {
    layer: 'crash',
    postgres,
    control: ['draft', 'final'],
    injections: [1, 2],
  },
} as const

test('a crash pass covers the uninterrupted control and each requested lost reply', (t) => {
  const { second, run, reader, writer, result } = reuse(t, databaseFiles, crash)
  for (const point of [1, 2]) {
    const selected = { ...crash, work: { ...crash.work, injections: [point] } }
    const fresh = run(writer, second, selected, publish)
    assert.equal(fresh.cache, 'miss')
    assert.deepEqual(fresh.result.work, selected.work)
  }
  const changed = {
    ...crash,
    work: { ...crash.work, control: ['final', 'draft'] },
  }
  assert.equal(run(reader, second, changed, () => failed).cache, 'miss')
  const fresh = run(reader, second, { ...crash, purpose: 'control' }, publish)
  assert.deepEqual(fresh, { cache: 'disabled', result })
})

test('a green file summary cannot cover unknown inputs or missing layer evidence', (t) => {
  const { first } = checkouts(t, acceptanceFiles)
  const { writer, run, remote } = cache(acceptanceFiles)
  const upload = t.mock.method(remote, 'upload')
  const summary = {
    exit: 0,
    file: database.file,
    passed: true,
    cases: [{ name: 'publish', status: 'passed' }],
  }
  for (const work of [
    { ...database.work, postgres: '' },
    { ...acceptance.work, scenarios: [] },
    { ...acceptance.work, scenarios: ['preview'] },
    { ...crash.work, control: [] },
    { ...crash.work, injections: [3] },
  ]) {
    const selected = { ...database, work }
    assert.equal(
      run(writer, first, selected, () => ({ ...summary, work })).cache,
      'disabled',
    )
  }
  for (const [selected, work] of [
    [database, { ...database.work, postgres: '17.1' }],
    [acceptance, { ...acceptance.work, scenarios: ['draft'] }],
    [crash, { ...crash.work, control: ['final', 'draft'] }],
    [crash, { ...crash.work, injections: [1] }],
  ] as const) {
    assert.equal(
      run(writer, first, selected, () => ({ ...summary, work })).cache,
      'miss',
    )
  }
  assert.equal(upload.mock.callCount(), 0)
})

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
const pass = {
  exit: 0,
  file,
  passed: true,
  cases: [secondCase, pair],
  work: task.work,
}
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
