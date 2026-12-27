import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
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
  const parent = mkdtempSync(join(tmpdir(), 'extended-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  // Trimming the checkout path would put its own approval record outside it.
  const cwd = join(parent, 'event ')
  mkdirSync(cwd)
  const env = {
    BASE: '',
    HEAD_SHA: '',
    GITHUB_SHA: '',
    ORDINARY_SHA: '',
    ROOT_SHA: '',
    CURRENT: '',
    PLAN: '',
    RECEIPT: '',
    PATH: process.env.PATH ?? '',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ATTEMPT: '1',
    FORCED: 'false',
    ORDINARY: 'success',
    ROOT: 'success',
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
  function select(overrides = {}) {
    const selection = run('select', overrides)
    assert.equal(selection.status, 0, selection.stderr)
    const plan = /^plan=(.+)$/m.exec(selection.stdout)?.[1]
    assert.ok(plan)
    return plan
  }
  function mainPush() {
    const push = { GITHUB_EVENT_NAME: 'push', EXTENDED: 'skipped', RECEIPT: '' }
    return { ...push, PLAN: select(push) }
  }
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
    env.ROOT_SHA = env.GITHUB_SHA
    env.CURRENT = JSON.stringify({
      base: env.BASE,
      head: env.HEAD_SHA,
      forced: false,
    })
    env.PLAN = select()
    return env.PLAN
  }
  git('mv', 'tool.ts', 'README.md')
  const plan = integrate('rename')
  return { cwd, env, git, run, integrate, plan, mainPush }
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
    { ROOT: '' },
    { ROOT: 'failure' },
    { ROOT: 'skipped' },
    { ROOT: 'cancelled' },
    { ROOT_SHA: env.BASE },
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
  assert.equal(
    replay({ incidents: [] }, { ROOT: undefined, ROOT_SHA: undefined }).status,
    0,
  )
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

function passing(event: string, revision: string) {
  return {
    event,
    revision,
    attempt: 1,
    executionMs: 1000,
    scheduleDelayMs: null,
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
}

test('candidate qualification needs a verified recovery, even after a corrective merge or a passing retry', (t) => {
  const { env, git, run, integrate, mainPush } = integration(t)
  const open = investigation(env.BASE)
  git('rm', '-q', 'README.md')
  integrate('candidate')
  const first = env.BASE
  const snapshot = { ...clear, revision: env.GITHUB_SHA, incidents: [open] }
  const main = mainPush()
  const candidate = passing('push', env.GITHUB_SHA)
  const qualify = (changes = {}, overrides = {}) =>
    run(
      'candidate',
      { ...main, ...overrides },
      { ...snapshot, candidate, ...changes },
    )
  assert.equal(qualify().status, 1)
  assert.equal(qualify({ incidents: [] }).status, 0)
  assert.equal(
    qualify({ incidents: [] }, { ROOT: undefined, ROOT_SHA: undefined }).status,
    0,
  )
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
    { executionMs: null },
    { scheduleDelayMs: undefined },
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

function assessment(t: TestContext) {
  const fixture = integration(t)
  const { cwd, env, plan } = fixture
  env.RECEIPT = plan
  const outside = mkdtempSync(join(tmpdir(), 'approval-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const file = join(outside, 'record.json')
  const scheduled = {
    repository: { full_name: 'to11ai/nigel' },
    head_repository: { full_name: 'to11ai/nigel' },
    workflow_id: 97,
    path: '.github/workflows/deterministic.yml',
    event: 'schedule',
    head_branch: 'main',
    head_sha: env.BASE,
    run_number: 1,
    run_attempt: 1,
    id: 25,
    status: 'completed',
    conclusion: 'failure',
    run_started_at: '2026-01-01T00:55:00Z',
    updated_at: '2026-01-01T01:00:00Z',
  }
  const open = investigation(env.BASE)
  const record = {
    ...clear,
    revision: env.GITHUB_SHA,
    workflow: 97,
    schedule: [[25, 1, env.BASE, 'failure']],
    incidents: [open],
  }
  writeFileSync(
    join(outside, 'gh'),
    `#!/bin/sh
case "$*" in
  'api --hostname github.com --method GET --paginate --slurp repos/to11ai/nigel/actions/workflows/deterministic.yml/runs?per_page=100') echo "$PAGES" ;;
  'api --hostname github.com --method GET repos/to11ai/nigel/actions/runs/25/attempts/1') echo "$FIRST" ;;
  *) exit 1 ;;
esac`,
    { mode: 0o755 },
  )
  const pages = [{ total_count: 1, workflow_runs: [scheduled] }]
  function assess(changes = {}, overrides = {}, path = file, digest?: string) {
    const bytes = JSON.stringify({ ...record, ...changes })
    writeFileSync(path, bytes)
    return spawnSync(
      process.execPath,
      [
        resolve('scripts/extended.ts'),
        'assess',
        path,
        '--trusted-sha256',
        digest ?? createHash('sha256').update(bytes).digest('hex'),
      ],
      {
        cwd,
        env: {
          ...env,
          PATH: `${outside}:${env.PATH}`,
          PAGES: JSON.stringify(pages),
          FIRST: JSON.stringify(scheduled),
          ...overrides,
        },
        encoding: 'utf8',
      },
    )
  }
  return { ...fixture, assess, scheduled, record, open, file }
}

test('assessment requires a separately approved correction and every required result', (t) => {
  const { assess, env, open, cwd, file } = assessment(t)
  const correction = {
    ...open,
    decision: { ...open.journal, scenario: 'issue', merge: env.GITHUB_SHA },
  }
  const corrected = { incidents: [correction] }
  const result = assess(corrected)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /#71: issue corrective/)
  assert.equal(
    assess(corrected, { ROOT: undefined, ROOT_SHA: undefined }).status,
    0,
  )
  assert.equal(assess().status, 1)
  assert.equal(assess(corrected, {}, join(cwd, 'record')).status, 1)
  assert.equal(assess(corrected, {}, file, '0'.repeat(64)).status, 1)
  assert.equal(assess({ ...corrected, humanHold: true }).status, 1)
  assert.equal(assess(corrected, { ORDINARY: 'cancelled' }).status, 1)
  assert.equal(assess(corrected, { RECEIPT: '' }).status, 1)
  assert.equal(assess({ incidents: [correction, correction] }).status, 1)
  correction.decision.merge = env.HEAD_SHA
  assert.equal(assess(corrected).status, 1)
})

test('assessment reads every scheduled attempt and refuses unclassified or missing history even for documentation', (t) => {
  const { git, env, integrate, assess, scheduled, open, record } = assessment(t)
  git('rm', '-q', 'README.md')
  integrate('docs')
  env.EXTENDED = 'skipped'
  env.RECEIPT = ''
  const retry = { ...scheduled, run_attempt: 2, conclusion: 'success' }
  const read = (run = retry, total_count = 1) => ({
    PAGES: JSON.stringify([{ total_count, workflow_runs: [run] }]),
  })
  const revision = env.GITHUB_SHA
  const reviewed = {
    revision,
    schedule: [...record.schedule, [25, 2, scheduled.head_sha, 'success']],
  }
  assert.equal(assess({ ...reviewed, incidents: [] }, read()).status, 1)
  assert.equal(assess({ revision }, read()).status, 1)
  const unrelated = assess(reviewed, read())
  assert.equal(unrelated.status, 0, unrelated.stderr)
  assert.match(unrelated.stdout, /#71: issue unrelated/)
  const lost = { ...open, journal: { ...open.journal, number: null } }
  assert.equal(assess({ ...reviewed, incidents: [lost] }, read()).status, 0)
  const cancelled = { ...scheduled, conclusion: 'cancelled' }
  const classified = {
    revision,
    schedule: [[25, 1, scheduled.head_sha, 'cancelled']],
  }
  assert.equal(assess(classified, read(cancelled)).status, 0)
  assert.equal(
    assess({ ...classified, incidents: [] }, read(cancelled)).status,
    1,
  )
  assert.equal(
    assess({ ...reviewed, verification: 'compromised' }, read()).status,
    1,
  )
  for (const change of [
    { PAGES: '' },
    { PAGES: '[]' },
    read(retry, 2),
    read({ ...retry, run_number: 2 }),
    read({ ...retry, status: 'queued' }),
    read({ ...retry, workflow_id: 98 }),
    read({ ...retry, head_branch: 'feature' }),
    read({ ...retry, path: '.github/workflows/other.yml' }),
    read({ ...retry, event: 'workflow_dispatch' }),
    { FIRST: '' },
    { FIRST: JSON.stringify({ ...scheduled, id: 24 }) },
    { FIRST: JSON.stringify({ ...scheduled, conclusion: 'cancelled' }) },
    { FIRST: JSON.stringify({ ...scheduled, head_sha: revision }) },
    { FIRST: JSON.stringify({ ...scheduled, repository: null }) },
  ])
    assert.equal(
      assess(reviewed, { ...read(), ...change }).status,
      1,
      JSON.stringify(change),
    )
})

test('candidate recovery must be a real later first-attempt success on Actions', (t) => {
  const { assess, scheduled, record, open, env, mainPush } = assessment(t)
  const main = mainPush()
  const revision = env.GITHUB_SHA
  const candidate = passing('push', revision)
  const recovered = {
    ...scheduled,
    id: 27,
    run_number: 2,
    head_sha: revision,
    conclusion: 'success',
    run_started_at: '2026-01-01T06:30:00Z',
    updated_at: '2026-01-01T06:35:00Z',
  }
  const decision = {
    ...open.journal,
    scenario: 'issue',
    recovery: { id: 27, revision, report: passing('schedule', revision) },
  }
  const tag = {
    ...recovered,
    id: 28,
    run_number: 3,
    event: 'push',
    head_branch: 'v0.1.0-rc.1',
  }
  const resolved = {
    candidate,
    candidateRun: 28,
    incidents: [{ ...open, decision }],
  }
  const read = (run = recovered, push = tag) => ({
    ...main,
    PAGES: JSON.stringify(
      [push, run, scheduled].map((item) => ({
        total_count: 3,
        workflow_runs: [item],
      })),
    ),
  })
  const schedule = [...record.schedule, [27, 1, revision, 'success']]
  const current = { ...resolved, schedule }
  assert.equal(assess({ ...current, incidents: [open] }, read()).status, 1)
  assert.equal(assess({ ...current, candidate: null }, read()).status, 1)
  assert.equal(assess({ ...current, humanHold: true }, read()).status, 1)
  const pass = assess(current, read())
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /#71: issue recovered/)
  for (const change of [
    { run_attempt: 2 },
    { conclusion: 'failure' },
    { status: 'queued' },
    { head_sha: env.BASE },
    { head_branch: 'main' },
    { event: 'workflow_dispatch' },
    { head_repository: { full_name: 'acme/api' } },
    { path: '.github/workflows/other.yml' },
    { id: 29 },
  ])
    assert.equal(
      assess(current, read(recovered, { ...tag, ...change })).status,
      1,
      JSON.stringify(change),
    )
  assert.equal(
    assess({ ...current, candidateRun: undefined }, read()).status,
    1,
  )
  assert.equal(
    assess(current, read({ ...recovered, updated_at: scheduled.updated_at }))
      .status,
    1,
  )
  assert.equal(
    assess(
      current,
      read({ ...recovered, run_started_at: 'Jan 1 2026 06:00 UTC' }),
    ).status,
    1,
  )
  assert.equal(
    assess(
      { ...current, candidate: { ...candidate, executionMs: null } },
      read(),
    ).status,
    1,
  )
  assert.equal(
    assess(
      current,
      read({ ...recovered, run_started_at: scheduled.updated_at }),
    ).status,
    1,
  )
  const withoutRecovery = (run = scheduled) => ({
    ...main,
    PAGES: JSON.stringify([
      { total_count: 2, workflow_runs: [{ ...tag, run_number: 2 }, run] },
    ]),
  })
  assert.equal(assess(resolved, withoutRecovery()).status, 1)
  const retry = { ...scheduled, run_attempt: 2, conclusion: 'success' }
  const afterRetry = [
    ...record.schedule,
    [25, 2, scheduled.head_sha, 'success'],
  ]
  assert.equal(
    assess({ ...resolved, schedule: afterRetry }, withoutRecovery(retry))
      .status,
    1,
  )
})
