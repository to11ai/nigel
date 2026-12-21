import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { impact } from './extended.ts'

const all = [
  'issue',
  'questions',
  'redirect',
  'restart',
  'replay',
  'publication',
  'cancel',
  'masking',
  'isolation',
]

test('documentation skips only extended work and the label overrides it', () => {
  const docs = ['README.md', 'docs/design/overview.md']
  assert.deepEqual(impact(docs, false).names, [])
  assert.deepEqual(impact(docs, true).names, all)
  assert.deepEqual(
    impact([...docs, 'packages/engine/src/cli/up.ts'], false).names,
    ['issue', 'questions', 'restart'],
  )
})

test('shared infrastructure, unknown inputs and common product dependencies run every scenario', () => {
  for (const path of [
    'pnpm-lock.yaml',
    'unknown',
    '.github/workflows/check.yml',
    '.nigel/process.yaml',
    'packages/engine/test/e2e/scenarios.ts',
    ...[
      'engine/create',
      'store/database',
      'runner/runner',
      'sandbox/types',
      'harness/types',
    ].map((name) => `packages/engine/src/${name}.ts`),
  ]) {
    assert.deepEqual(impact([path], false).names, all, path)
  }
})

test('required verdict recomputes both sides of a rename and rejects stale or missing evidence', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'extended-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = {
    BASE: '',
    HEAD_SHA: '',
    GITHUB_SHA: '',
    ORDINARY_SHA: '',
    CURRENT: '',
    PLAN: '',
    RECEIPT: '',
    PATH: process.env.PATH ?? '',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ATTEMPT: '1',
    FORCED: 'false',
    ORDINARY: 'success',
    SELECTION: 'success',
    EXTENDED: 'success',
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', 'alice')
  git('config', 'user.email', 'alice@example.org')
  writeFileSync(join(cwd, 'tool.ts'), 'content')
  git('add', '.')
  git('commit', '-qm', 'base')
  const run = (mode: string, overrides = {}) =>
    spawnSync(process.execPath, [resolve('scripts/extended.ts'), mode], {
      cwd,
      env: { ...env, ...overrides },
      encoding: 'utf8',
    })
  function integrate(message: string) {
    env.BASE = git('rev-parse', 'HEAD')
    git('commit', '-qm', message)
    env.HEAD_SHA = git('rev-parse', 'HEAD')
    env.GITHUB_SHA = git(
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      env.BASE,
      '-p',
      env.HEAD_SHA,
      '-m',
      'merge',
    )
    git('update-ref', 'HEAD', env.GITHUB_SHA)
    env.ORDINARY_SHA = env.GITHUB_SHA
    env.CURRENT = JSON.stringify({
      base: env.BASE,
      head: env.HEAD_SHA,
      forced: false,
    })
    const selection = run('select')
    assert.equal(selection.status, 0, selection.stderr)
    const plan = /^plan=(.+)$/m.exec(selection.stdout)?.[1]
    assert.ok(plan)
    env.PLAN = plan
    return plan
  }
  git('mv', 'tool.ts', 'README.md')
  const plan = integrate('rename')
  assert.deepEqual(JSON.parse(plan).names, all)
  const output = join(cwd, 'output')
  const runner = { PATH: `${cwd}:${env.PATH}`, GITHUB_OUTPUT: output }
  writeFileSync(
    join(cwd, 'pnpm'),
    '#!/bin/sh\necho "$@" > args\nexit "$RESULT"\n',
    { mode: 0o755 },
  )
  assert.notEqual(run('run', { ...runner, RESULT: '1' }).status, 0)
  assert.equal(existsSync(output), false)
  assert.equal(run('run', { ...runner, RESULT: '0' }).status, 0)
  assert.equal(
    readFileSync(join(cwd, 'args'), 'utf8').trim(),
    `test:e2e ${all.join(' ')}`,
  )
  env.RECEIPT = readFileSync(output, 'utf8').trim().slice('receipt='.length)
  const check = run('check')
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /publication/)
  for (const change of [
    { PLAN: '' },
    { PLAN: plan.replace(env.GITHUB_SHA, env.BASE) },
    { RECEIPT: '' },
    { SELECTION: 'skipped' },
    { ORDINARY: 'failure' },
    { ORDINARY_SHA: env.BASE },
    { EXTENDED: 'cancelled' },
    { EXTENDED: 'skipped' },
    { EXTENDED: 'failure' },
    { CURRENT: env.CURRENT.replace('false', 'true') },
    { GITHUB_RUN_ATTEMPT: '2' },
    { BASE: '' },
    { GITHUB_SHA: env.BASE },
    { HEAD_SHA: env.BASE },
  ])
    assert.notEqual(run('check', change).status, 0, JSON.stringify(change))

  const older = env.BASE
  git('rm', '-q', 'README.md')
  integrate('delete documentation')
  env.EXTENDED = 'skipped'
  env.RECEIPT = ''
  assert.equal(run('check').status, 0)
  // The older event includes the tool deletion. Only the merge's first parent
  // gives the documentation-only change that the current PR introduces.
  const first = env.BASE
  env.BASE = older
  const selection = run('select')
  assert.equal(selection.status, 0, selection.stderr)
  assert.equal(selection.stdout, `plan=${env.PLAN}\nrun=false\n`)
  const current = run('check')
  assert.equal(current.status, 0, current.stderr)
  assert.ok(
    current.stdout.includes(
      `Event base ${older} differs from merge base ${first}`,
    ),
  )
  for (const tip of [first, env.HEAD_SHA]) {
    assert.equal(
      run('check', { CURRENT: env.CURRENT.replace(tip, older) }).status,
      1,
    )
  }
  assert.equal(run('check', { ORDINARY: 'skipped' }).status, 1)
  assert.equal(
    run('check', { CURRENT: env.CURRENT.replace('false', 'true') }).status,
    1,
  )
  assert.equal(run('check', { RECEIPT: plan }).status, 1)
})
