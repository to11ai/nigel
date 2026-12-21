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
import { type TestContext, test } from 'node:test'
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

function integration(t: TestContext) {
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
  const run = (mode: string, overrides = {}, snapshot?: unknown) =>
    spawnSync(process.execPath, [resolve('scripts/extended.ts'), mode], {
      cwd,
      env: { ...env, ...overrides },
      input: typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot),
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
  return { cwd, env, git, run, integrate, plan }
}

test('required verdict recomputes both sides of a rename and rejects stale or missing evidence', (t) => {
  const { cwd, env, git, run, integrate, plan } = integration(t)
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

const clear = { complete: true, verification: 'sound', humanHold: false }

test('offline replay never fetches a missing parent tree', (t) => {
  const { cwd, git, env, run, plan } = integration(t)
  const tree = git('rev-parse', 'HEAD^1^{tree}')
  git('remote', 'add', 'origin', join(cwd, 'missing'))
  git('config', 'remote.origin.promisor', 'true')
  rmSync(join(cwd, '.git/objects', tree.slice(0, 2), tree.slice(2)))
  const result = run(
    'replay',
    { GIT_TRACE: '1', RECEIPT: plan },
    {
      ...clear,
      revision: env.GITHUB_SHA,
      incidents: [],
    },
  )
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stderr, /git fetch|git-upload-pack/)
})

function investigation(failed: string) {
  const journal = {
    number: 71,
    evidence: [`Run 25 attempt 1 at ${failed}`],
    pending: null,
  }
  return { scenario: 'issue', journal }
}

test('an incident holds the affected merge except for a checked correction and never lifts an objection', (t) => {
  const { env, git, run, integrate, plan } = integration(t)
  env.RECEIPT = plan
  const open = investigation(env.BASE)
  const { journal } = open
  const snapshot = { ...clear, revision: env.GITHUB_SHA, incidents: [open] }
  const replay = (changes = {}, overrides = {}) =>
    run('replay', overrides, { ...snapshot, ...changes })
  assert.equal(replay({ incidents: [] }).status, 0)
  const duplicate = `${JSON.stringify(snapshot).slice(0, -1)},"incidents":[]}`
  assert.equal(run('replay', {}, duplicate).status, 1)
  const held = replay()
  assert.equal(held.status, 1)
  assert.match(held.stdout, /#71: issue held/)
  assert.equal(
    replay({ incidents: [{ scenario: 'suite', journal: null }] }).status,
    1,
  )
  const correction = {
    ...open,
    decision: {
      number: 71,
      scenario: 'issue',
      evidence: journal.evidence,
      merge: env.GITHUB_SHA,
    },
  }
  const corrected = { incidents: [correction] }
  assert.equal(replay(corrected).status, 0)
  const missing = run('replay', {}, 'private-snapshot')
  assert.equal(missing.status, 1)
  assert.doesNotMatch(missing.stderr + missing.stdout, /private-snapshot/)
  assert.equal(replay(corrected, { ORDINARY: 'failure' }).status, 1)
  assert.equal(replay(corrected, { RECEIPT: '' }).status, 1)
  assert.equal(replay(corrected, { SELECTION: 'skipped' }).status, 1)
  assert.equal(replay({ ...corrected, humanHold: true }).status, 1)
  assert.equal(replay({ ...corrected, verification: 'compromised' }).status, 1)
  for (const change of [
    { journal: null },
    { journal: { ...journal, pending: 'unconfirmed' } },
    {
      journal: {
        ...journal,
        evidence: [...journal.evidence, `Run 26 attempt 1 at ${env.BASE}`],
      },
    },
    { decision: { ...correction.decision, merge: env.HEAD_SHA } },
    { decision: { ...correction.decision, number: 72 } },
  ])
    assert.equal(
      replay({ incidents: [{ ...correction, ...change }] }).status,
      1,
    )
  assert.equal(
    replay({ incidents: [correction, { scenario: 'masking', journal: null }] })
      .status,
    1,
  )

  git('rm', '-q', 'README.md')
  integrate('delete documentation')
  env.EXTENDED = 'skipped'
  env.RECEIPT = ''
  assert.equal(replay().status, 1)
  snapshot.revision = env.GITHUB_SHA
  const unrelated = replay()
  assert.equal(unrelated.status, 0)
  assert.match(unrelated.stdout, /#71: issue unrelated/)
  assert.equal(
    replay({ incidents: [{ scenario: 'issue', journal: null }] }).status,
    0,
  )
  assert.equal(replay({ incidents: [{ scenario: 'unknown' }] }).status, 1)
  assert.equal(replay({ verification: 'compromised' }).status, 1)
  assert.equal(replay({ complete: false }).status, 1)
  assert.equal(replay({ humanHold: true }).status, 1)
})

test('candidate qualification needs a verified recovery, even after a corrective merge or a passing retry', (t) => {
  const { env, git, run, integrate } = integration(t)
  const open = investigation(env.BASE)
  git('rm', '-q', 'README.md')
  integrate('candidate')
  const first = env.BASE
  const snapshot = { ...clear, revision: env.GITHUB_SHA, incidents: [open] }
  const push = { GITHUB_EVENT_NAME: 'push', EXTENDED: 'skipped' }
  const selectionOnMain = run('select', push)
  const main = {
    ...push,
    PLAN: /^plan=(.+)$/m.exec(selectionOnMain.stdout)?.[1],
  }
  const candidate = {
    event: 'push',
    revision: env.GITHUB_SHA,
    attempt: 1,
    passed: true,
    scenarios: {
      issue: 'PP',
      questions: 'P',
      redirect: 'PPP',
      restart: 'PP',
      replay: 'P',
      publication: 'PP',
      cancel: 'P',
      masking: 'P',
      isolation: 'PP',
    },
  }
  const qualify = (changes = {}, overrides = {}) =>
    run(
      'candidate',
      { ...main, ...overrides },
      { ...snapshot, candidate, ...changes },
    )
  assert.equal(qualify().status, 1)
  assert.equal(qualify({ incidents: [] }).status, 0)
  assert.equal(qualify({ incidents: [] }, { ORDINARY: 'cancelled' }).status, 1)
  assert.equal(qualify({ incidents: [], candidate: null }).status, 1)
  assert.equal(
    qualify({ incidents: [], candidate: { ...candidate, revision: first } })
      .status,
    1,
  )
  const reviewed = {
    number: 71,
    scenario: 'issue',
    evidence: open.journal.evidence,
  }
  const correction = {
    ...open,
    decision: { ...reviewed, merge: env.GITHUB_SHA },
  }
  assert.equal(qualify({ incidents: [correction] }).status, 1)
  const recovery = {
    id: 27,
    revision: first,
    report: { ...candidate, event: 'schedule', revision: first },
  }
  const resolved = (changes = {}) => ({
    incidents: [
      {
        ...open,
        decision: { ...reviewed, recovery: { ...recovery, ...changes } },
      },
    ],
  })
  assert.equal(qualify(resolved()).status, 0)
  assert.equal(qualify({ ...resolved(), humanHold: true }).status, 1)
  assert.equal(qualify(resolved({ id: 25 })).status, 1)
  const other = git('commit-tree', 'HEAD^{tree}', '-m', 'separate history')
  for (const revision of [other, git('rev-parse', 'HEAD^1^1')]) {
    const report = { ...recovery.report, revision }
    assert.equal(qualify(resolved({ revision, report })).status, 1)
  }
  for (const change of [
    { attempt: 2 },
    { revision: env.GITHUB_SHA },
    { passed: false },
    { event: 'push' },
    { scenarios: { ...candidate.scenarios, issue: 'P?' } },
  ])
    assert.equal(
      qualify(resolved({ report: { ...recovery.report, ...change } })).status,
      1,
    )
})
