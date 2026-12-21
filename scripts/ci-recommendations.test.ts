import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { baseline } from './ci-baseline.ts'
import { progress } from './ci-progress.ts'
import { recommendations } from './ci-recommendations.ts'

const day = '2026-12-14'
const time = (seconds: number) =>
  new Date(Date.parse(day) + seconds * 1000).toISOString()
const head = 'a'.repeat(40)

function sample(
  id: number,
  start: number,
  conclusion = 'timed_out',
  label = 'ubuntu-latest',
) {
  const run = {
    id,
    head_sha: head,
    head_branch: 'topic',
    event: 'pull_request',
    created_at: time(start),
    run_attempt: 2,
  }
  const job = {
    id: id * 10,
    name: 'check',
    run_id: id,
    head_sha: head,
    run_attempt: 1,
    labels: [label],
    created_at: time(start),
    started_at: time(start),
    completed_at: time(start + 600),
    conclusion,
  }
  const retry = {
    ...job,
    id: job.id + 1,
    run_attempt: 2,
    conclusion: 'success',
  }
  return baseline(
    day,
    (path) =>
      path.includes('/jobs')
        ? [{ total_count: 2, jobs: [job, retry] }]
        : [{ total_count: 1, workflow_runs: [run] }],
    undefined,
    [
      {
        run: String(id),
        head,
        base: 'b'.repeat(40),
        integration: id.toString(16).padStart(40, '0'),
        attempt: 1,
      },
    ],
  )
}

function activity(run: number, start: number, event = 'tests-start') {
  const step = {
    name: 'Run pnpm check',
    started_at: time(start),
    completed_at: time(start + 600),
    conclusion: 'cancelled',
  }
  return {
    run,
    job: run * 10,
    attempt: 1,
    ...progress(
      [step],
      `${time(start + 10)} check ${event} ms=10 root=unknown engine=unknown\n${time(start + 595)} check elapsed ms=595000 root=unknown engine=unknown`,
    ),
  }
}

test('one timeout investigation retains repeated heads and simultaneous runs, never duplicate deliveries or retry progress', () => {
  const first = sample(1, 0)
  const second = sample(2, 100)
  const reports = [second, first, second, first]
  const observations = [
    activity(1, 0),
    activity(2, 100),
    activity(3, 100),
    { ...activity(3, 100, 'database-start'), attempt: 2, job: 31 },
  ]
  const before = recommendations({ baselines: reports, progress: observations })
  assert.equal(before.length, 1)
  assert.equal(before[0]?.action, 'flag')
  const baselines = [...reports, sample(3, 100)]
  const result = recommendations({ baselines, progress: observations })
  assert.deepEqual(
    result,
    recommendations({
      baselines: baselines.reverse(),
      progress: observations.reverse(),
    }),
  )
  assert.equal(result.length, 1)
  const [finding] = result
  assert.ok(finding)
  assert.equal(finding.action, 'investigate')
  assert.equal(finding.phase, 'tests')
  assert.equal(finding.occurrences, 3)
  assert.equal(
    finding.first.url,
    'https://github.com/to11ai/nigel/actions/runs/1/attempts/1',
  )
  assert.equal(
    finding.latest.url,
    'https://github.com/to11ai/nigel/actions/runs/3/attempts/1',
  )
  assert.equal(finding.latest.last, time(110))
  assert.equal(finding.latest.state, 'suspected_stall')
  assert.equal(finding.latest.count24h, 3)
  assert.equal(finding.recovery.length, 0)
})

test('a closed phase preserves the last activity without naming a cause', () => {
  const item = activity(1, 0, 'database-ready')
  const [finding] = recommendations({
    baselines: [sample(1, 0)],
    progress: [item],
  })
  assert.equal(finding?.phase, 'unknown')
  assert.equal(finding?.first.lastPhase, 'database')
  assert.equal(finding?.first.last, time(10))
  assert.equal(finding?.first.state, 'insufficient_evidence')
})

test('measure only later successful first attempts in the same class, after the latest occurrence', () => {
  const baselines = [
    sample(1, 0),
    sample(2, 700, 'success'),
    sample(3, 1400),
    sample(4, 1900, 'success'),
    sample(5, 2200, 'success', 'ubuntu-24.04'),
    sample(6, 2200, 'cancelled'),
    sample(7, 2300, 'failure'),
    sample(8, 2400, 'success'),
  ]
  const [finding] = recommendations({ baselines })
  assert.equal(finding?.phase, 'unknown')
  assert.deepEqual(
    finding?.recovery.map((r) => [r.run, r.seconds]),
    [[8, 600]],
  )
  assert.equal(finding?.occurrences, 2)
  assert.throws(
    () =>
      recommendations({ baselines: [...baselines, sample(1, 0, 'success')] }),
    /Conflicting/,
  )
})

test('a slow suite and a suspected stall do not establish the same fault', () => {
  const moving = activity(1, 0)
  moving.phases.tests.last = time(590)
  moving.phases.tests.state = 'slow_progress'
  const rows = recommendations({
    baselines: [sample(1, 0), sample(2, 1)],
    progress: [moving, activity(2, 1)],
  })
  assert.deepEqual(
    rows.map((row) => row.cause),
    ['timeout:slow_progress', 'timeout:suspected_stall'],
  )
})

test('only exact issue matches supply numeric owners, with partial reads and unowned work visible', () => {
  const baselines = [sample(1, 0), sample(2, 1)]
  const progress = [activity(1, 0), activity(2, 1, 'database-start')]
  const title = 'CI: ordinary/ubuntu-latest/tests/timeout:suspected_stall'
  const issue = { number: 12, title, assignees: [{ id: 81 }] }
  const issues = {
    repository: 'to11ai/nigel',
    totalCount: 3,
    nodes: [
      issue,
      { ...issue, number: 13, title: `${title} extra` },
      {
        ...issue,
        number: 14,
        title: title.replace('/tests/', '/database/'),
        assignees: [],
      },
    ],
  }
  for (const totalCount of [3, 4]) {
    const result = recommendations({
      baselines,
      progress,
      issues: { ...issues, totalCount },
    })
    assert.equal(result.length, 2)
    const tests = result.find((r) => r.phase === 'tests')
    assert.equal(tests?.lookup, totalCount === 3 ? 'complete' : 'incomplete')
    assert.deepEqual(tests?.matches, [{ number: 12, owners: [81] }])
    assert.equal(tests?.unowned, false)
    assert.equal(result.find((r) => r.phase === 'database')?.unowned, true)
  }
  const [missing] = recommendations({
    baselines,
    issues: { ...issues, repository: 'other/repo' },
  })
  assert.equal(missing?.lookup, 'incomplete')
  assert.deepEqual(missing?.matches, [])
})

test('the offline command never echoes forged fields or parse diagnostics', () => {
  const item = activity(1, 0)
  const baselines = [sample(1, 0)]
  const input = {
    baselines,
    progress: [
      {
        ...item,
        phases: {
          ...item.phases,
          tests: { ...item.phases.tests, state: 'PRIVATE' },
        },
      },
    ],
    log: 'PRIVATE',
    notify: 'PRIVATE',
    url: 'PRIVATE',
    issues: {
      repository: 'to11ai/nigel',
      totalCount: 1,
      nodes: [
        {
          title: 'CI: ordinary/ubuntu-latest/unknown/timeout',
          number: 22,
          assignees: [{ id: ['PRIVATE'] }],
        },
      ],
    },
  }
  for (const [text, status] of [
    [JSON.stringify(input), 0],
    ['{"PRIVATE":', 1],
    [JSON.stringify(input).replace(head, 'PRIVATE'), 1],
  ] as const) {
    const run = spawnSync(process.execPath, ['scripts/ci-recommendations.ts'], {
      input: text,
      encoding: 'utf8',
      env: { PATH: '' },
    })
    assert.doesNotMatch(run.stderr + run.stdout, /PRIVATE/)
    assert.equal(run.status, status)
    if (!status) assert.equal(JSON.parse(run.stdout)[0].phase, 'unknown')
  }
})

test('timing faults and scheduled cases keep distinct identities and reuse their own investigations', () => {
  const timing = {
    run: 1,
    attempt: 1,
    fault: 42,
    integration: '1'.padStart(40, '0'),
  }
  const scheduled = {
    run: 10,
    attempt: 1,
    scenario: 'redirect',
    position: 1,
    head,
    startedAt: time(0),
    seconds: 10,
    passed: false,
    runnerClass: 'ubuntu-latest' as const,
  }
  const issue = {
    number: 33,
    title: 'Scheduled acceptance: redirect case 1',
    assignees: [{ id: 7 }],
  }
  const result = recommendations({
    baselines: [sample(1, 0, 'failure'), sample(2, 701, 'success')],
    timing: [
      timing,
      { ...timing, fault: 43 },
      { ...timing, run: 2, integration: '2'.padStart(40, '0') },
      { ...timing, attempt: 2, fault: 44 },
    ],
    scheduled: [
      scheduled,
      scheduled,
      { ...scheduled, position: 2 },
      { ...scheduled, attempt: 2, passed: true },
      { ...scheduled, run: 11, startedAt: time(50), passed: true },
    ],
    issues: { repository: 'to11ai/nigel', totalCount: 1, nodes: [issue] },
  })
  assert.equal(result.length, 4)
  assert.deepEqual(
    result
      .filter((r) => r.related?.endsWith('/1056'))
      .map((r) => [r.cause, r.recovery.length]),
    [
      ['timing:42', 1],
      ['timing:43', 0],
    ],
  )
  const cases = result.filter((r) => r.related?.endsWith('/1021'))
  assert.deepEqual(
    cases.map((r) => [r.occurrences, r.matches.length, r.recovery.length]),
    [
      [1, 1, 1],
      [1, 0, 0],
    ],
  )
  assert.equal(cases[0]?.matches[0]?.number, 33)
})
