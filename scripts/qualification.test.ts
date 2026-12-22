import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { replay } from './fixtures/ci-trial.ts'

const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
const stale = '4'.repeat(40)

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qualification-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const scheduled = {
    repository: { full_name: 'to11ai/nigel' },
    head_repository: { full_name: 'to11ai/nigel' },
    workflow_id: 7,
    path: '.github/workflows/deterministic.yml',
    event: 'schedule',
    head_branch: 'main',
    head_sha: stale,
    run_number: 1,
    run_attempt: 1,
    id: 11,
    status: 'completed',
    conclusion: 'success',
    run_started_at: '2026-01-01T00:20:00Z',
    updated_at: '2026-01-01T00:25:00Z',
  }
  const tag = {
    ...scheduled,
    id: 12,
    event: 'push',
    head_sha: revision,
    head_branch: 'v0.1.0-rc.1',
    run_number: 2,
  }
  const check = {
    ...scheduled,
    id: 13,
    event: 'push',
    head_sha: revision,
    path: '.github/workflows/check.yml',
  }
  const campaign = {
    ...check,
    id: 14,
    event: 'schedule',
    path: '.github/workflows/campaign.yml',
  }
  const jobs = ['ordinary', 'selection', 'check'].map((name, id) => ({
    name,
    id: id + 1,
    run_id: 13,
    head_sha: revision,
    run_attempt: 1,
    conclusion: 'success',
  }))
  const comparison = structuredClone(replay())
  comparison.pins.tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
    encoding: 'utf8',
  }).trim()
  for (const row of comparison.samples) row.report.tree = comparison.pins.tree
  const record = {
    comparison,
    source: 'fixture',
    revision,
    workflow: 7,
    complete: true,
    verification: 'sound',
    humanHold: false,
    incidents: [],
    schedule: [[11, 1, stale, 'success']],
    candidateRun: 12,
    candidate: {
      event: 'push',
      revision,
      attempt: 1,
      executionMs: 5000,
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
    },
    ordinary: {
      head: revision,
      integration: revision,
      run: '13',
      attempt: 1,
      status: 'passed',
      exit: 0,
      durationMs: 8000,
    },
    campaign: [
      ...['control', 'stress', 'concurrency', 'crash'].map((phase) => ({
        phase,
        seed: 15,
        workers: phase === 'concurrency' ? 2 : 1,
        shuffle: phase === 'stress',
        order: ['12_0', '12_1'],
        status: 0,
        outcome: 'passed',
        executionMs: 300,
        drops: phase === 'crash' ? 91 : null,
        firstFailedCase: null,
        firstFailedDrop: null,
      })),
      {
        event: 'schedule',
        run: '14',
        revision,
        attempt: 1,
        passed: true,
        runnerMs: 2000,
        firstFailure: null,
      },
    ],
    live: {
      required: ['result'],
      results: [
        {
          scenario: 'result',
          revision,
          attempt: 1,
          kind: 'live',
          outcome: 'passed',
        },
      ],
    },
  }
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
case "$*" in
  *workflows/deterministic.yml/runs?per_page=100) echo "$TAGS" ;;
  *workflows/check.yml/runs?head_sha=${revision}*) echo "$CHECKS" ;;
  *workflows/campaign.yml/runs?head_sha=${revision}*) echo "$CAMPAIGNS" ;;
  *runs/13/attempts/1/jobs?per_page=100) echo "$JOBS" ;;
  *runs/11/attempts/1) echo "$SCHEDULED_FIRST" ;;
  *runs/14/attempts/1) echo "$FIRST" ;;
  *) exit 1 ;;
esac`,
    { mode: 0o755 },
  )
  function run(
    changes = {},
    env = {},
    input = JSON.stringify({ ...record, ...changes }),
  ) {
    const result = spawnSync(
      process.execPath,
      [
        'scripts/qualification.ts',
        revision,
        '--trusted-sha256',
        createHash('sha256').update(input).digest('hex'),
      ],
      {
        input,
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          TAGS: JSON.stringify([
            { total_count: 2, workflow_runs: [scheduled, tag] },
          ]),
          CHECKS: JSON.stringify([{ total_count: 1, workflow_runs: [check] }]),
          CAMPAIGNS: JSON.stringify([
            { total_count: 1, workflow_runs: [campaign] },
          ]),
          JOBS: JSON.stringify([{ total_count: jobs.length, jobs }]),
          ...env,
        },
      },
    )
    assert.doesNotMatch(result.stdout + result.stderr, /private-/)
    assert.ok(result.stdout, result.stderr)
    return { exit: result.status, report: JSON.parse(result.stdout) }
  }
  return { run, record, check, tag, scheduled, jobs, campaign }
}

test('only the tested main push and full candidate tag can supply CI evidence', (t) => {
  const { run, record, jobs, tag } = fixture(t)
  const control = run()
  assert.equal(control.exit, 0)
  assert.equal(control.report.source, 'fixture')
  assert.equal(control.report.scope, 'ci-only')
  assert.equal(control.report.revision, revision)
  assert.equal(control.report.ordinary.run, 13)
  assert.equal(control.report.deterministic.run, 12)
  for (const change of [
    { revision: stale },
    { ordinary: undefined },
    ...[
      { head: stale },
      { integration: stale },
      { run: '14' },
      { status: 'failed' },
      { exit: 1 },
      { attempt: 2 },
    ].map((fields) => ({ ordinary: { ...record.ordinary, ...fields } })),
    { candidate: { ...record.candidate, revision: stale } },
    {
      candidate: {
        ...record.candidate,
        scenarios: { ...record.candidate.scenarios, issue: 'P?' },
      },
    },
    { candidateRun: 13 },
    { humanHold: true },
    { complete: false },
  ])
    assert.equal(run(change).exit, 1, JSON.stringify(change))
  assert.ok(jobs[0])
  jobs[0].conclusion = 'skipped'
  assert.equal(run().exit, 1)
  jobs[0].conclusion = 'success'
  tag.run_attempt = 2
  assert.equal(run().exit, 1)
})

test('another successful tag cannot hide a failed manual run or tag on this commit', (t) => {
  const { run, scheduled, tag } = fixture(t)
  for (const prior of [
    tag,
    { ...scheduled, event: 'workflow_dispatch', head_sha: revision },
  ]) {
    const failure = { ...prior, run_number: 3, id: 17, conclusion: 'failure' }
    const result = run(
      {},
      {
        TAGS: JSON.stringify([
          { total_count: 3, workflow_runs: [scheduled, tag, failure] },
        ]),
      },
    )
    assert.equal(result.exit, 1)
    assert.deepEqual(result.report.blockedRuns, [
      { workflow: 'deterministic', run: 17, attempt: 1, conclusion: 'failure' },
    ])
  }
})

test('the report retains an open incident and refuses an omitted first failure', (t) => {
  const { run, scheduled } = fixture(t)
  scheduled.conclusion = 'failure'
  const schedule = [[11, 1, stale, 'failure']]
  const journal = {
    number: 71,
    pending: null,
    evidence: [`Run 11 attempt 1 at ${stale}`],
  }
  for (const changes of [{}, { humanHold: true }, { candidate: null }]) {
    const held = run({
      schedule,
      incidents: [{ scenario: 'issue', journal }],
      ...changes,
    })
    assert.equal(held.exit, 1)
    assert.deepEqual(held.report.incidents, ['#71: issue held'])
  }
  assert.equal(run().report.incidents, null)
  assert.equal(run({ schedule }).exit, 1)
  assert.equal(run().exit, 1)
})

test('a scheduled retry preserves the first failure and cannot conceal a failed tag', (t) => {
  const { run, scheduled, tag } = fixture(t)
  scheduled.run_attempt = 2
  tag.conclusion = 'failure'
  const journal = {
    number: 71,
    pending: null,
    evidence: [`Run 11 attempt 1 at ${stale}`],
  }
  for (const conclusion of ['startup_failure', 'stale', 'private-unknown']) {
    const result = run(
      {
        schedule: [
          [11, 1, stale, conclusion],
          [11, 2, stale, 'success'],
        ],
        incidents: [{ scenario: 'suite', journal }],
      },
      {
        SCHEDULED_FIRST: JSON.stringify({
          ...scheduled,
          run_attempt: 1,
          conclusion,
        }),
      },
    )
    assert.equal(result.exit, 1)
    assert.deepEqual(result.report.blockedRuns, [
      { workflow: 'deterministic', run: 12, attempt: 1, conclusion: 'failure' },
    ])
    if (conclusion === 'private-unknown') {
      assert.equal(result.report.incidents, null)
      assert.equal(result.report.scheduledFailures, null)
    } else {
      assert.deepEqual(result.report.incidents, ['#71: suite held'])
      assert.deepEqual(result.report.scheduledFailures, [
        { run: 11, revision: stale, attempt: 1, conclusion },
      ])
    }
  }
})

test('a green summary cannot replace a failed probe, missing crash sweep or prior campaign failure', (t) => {
  const { run, record, campaign } = fixture(t)
  assert.equal(run().report.campaign.drops, 91)
  const rows = record.campaign
  const changed = (i: number, fields: object) =>
    rows.map((row, j) => (j === i ? { ...row, ...fields } : row))
  for (const campaign of [
    undefined,
    rows.slice(1),
    rows.map((row) => ('seed' in row ? { ...row, seed: 731 } : row)),
    changed(1, { outcome: 'new_failure' }),
    changed(2, { order: ['12_0'] }),
    changed(3, { order: ['1'.repeat(65)] }),
    changed(3, { drops: null }),
    changed(4, { firstFailure: 'stress' }),
    changed(4, { revision: stale }),
    changed(4, { attempt: 2 }),
  ])
    assert.equal(run({ campaign }).exit, 1)
  const failed = {
    ...campaign,
    id: 15,
    event: 'workflow_dispatch',
    conclusion: 'failure',
  }
  assert.equal(
    run(
      {},
      {
        CAMPAIGNS: JSON.stringify([
          { total_count: 2, workflow_runs: [failed, campaign] },
        ]),
      },
    ).exit,
    1,
  )
})

test('unverified runs cannot hide other first failures in either order', (t) => {
  const { run, campaign } = fixture(t)
  const failed = { ...campaign, conclusion: 'failure' }
  for (const other of [
    { ...campaign, id: 15, run_attempt: 2 },
    { ...campaign, id: 15, head_sha: stale },
  ]) {
    for (const runs of [
      [other, failed],
      [failed, other],
    ]) {
      const result = run(
        {},
        {
          CAMPAIGNS: JSON.stringify([{ total_count: 2, workflow_runs: runs }]),
        },
      )
      assert.equal(result.exit, 1)
      assert.deepEqual(result.report.blockedRuns, [
        { workflow: 'campaign', run: 14, attempt: 1, conclusion: 'failure' },
      ])
    }
  }
})

test('retain known first conclusions before and after a passing retry without exposing unknown text', (t) => {
  const { run, campaign } = fixture(t)
  for (const conclusion of [
    'failure',
    'startup_failure',
    'stale',
    'action_required',
    'neutral',
    'private-unknown',
  ]) {
    const first = { ...campaign, conclusion }
    for (const latest of [first, { ...campaign, run_attempt: 2 }]) {
      const result = run(
        {},
        {
          CAMPAIGNS: JSON.stringify([
            { total_count: 1, workflow_runs: [latest] },
          ]),
          FIRST: JSON.stringify(first),
        },
      )
      assert.equal(result.exit, 1)
      assert.deepEqual(
        result.report.blockedRuns,
        conclusion === 'private-unknown'
          ? []
          : [{ workflow: 'campaign', run: 14, attempt: 1, conclusion }],
      )
    }
  }
})

test('only the required live cases count, with no free text in successful or failed reports', (t) => {
  const { run, record } = fixture(t)
  const live = record.live
  const result = live.results[0]
  const seeded = {
    environment: { KEY: 'private-environment' },
    credential: 'private-token',
    transcript: 'private-conversation',
  }
  const control = run(
    { ...seeded, live: { ...live, results: [{ ...result, ...seeded }] } },
    { TOKEN: 'private-secret' },
  )
  assert.equal(control.exit, 0)
  assert.deepEqual(control.report.live, ['result'])
  assert.equal(run({ live: { required: [], results: [] } }).exit, 0)
  for (const change of [
    undefined,
    {},
    { ...live, results: [] },
    { ...live, required: [] },
    ...[
      { attempt: 2 },
      { kind: 'scripted' },
      { revision: stale },
      { outcome: 'unsupported' },
      { outcome: 'untested' },
      { outcome: 'failed' },
      { scenario: 'private-case' },
    ].map((fields) => ({
      ...live,
      results: [{ ...result, ...fields, ...seeded }],
    })),
  ])
    assert.equal(run({ live: change }).exit, 1)
  assert.equal(run({}, {}, '{"source":"private-broken').exit, 1)
})

test('record matched performance separately from missing or lost fault detection', (t) => {
  const {
    run,
    record: { comparison },
  } = fixture(t)
  const { report } = run()
  assert.equal(report.comparison.cases, 2)
  assert.equal(report.comparison.faults, 1)
  assert.equal(report.comparison.control.verdict.median, 210)
  assert.equal(report.comparison.candidate.verdict.p95, 190)
  assert.equal(report.comparison.candidate.runner.perVerifiedIntegration, 484)
  assert.equal(run({ comparison: undefined }).exit, 1)
  assert.equal(run({ comparison: replay() }).exit, 1)
  assert.equal(
    run({
      comparison: {
        ...comparison,
        cases: [],
        faults: { length: 'private-token' },
      },
    }).exit,
    1,
  )
  const last = comparison.samples.at(-1)
  assert.ok(last)
  last.failures = []
  assert.equal(run().exit, 1)
})

test('keep just the masked report on failure as well as success for 90 days', () => {
  const action = readFileSync('scripts/qualification/action.yml', 'utf8')
  assert.match(
    action,
    /if: always\(\)\n +uses: actions\/upload-artifact@[a-f0-9]{40}/,
  )
  assert.match(
    action,
    /name: qualification-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}/,
  )
  assert.match(
    action,
    /path: \$\{\{ steps.verify.outputs.report \}\}\n +if-no-files-found: error\n +retention-days: 90\n/,
  )
})
