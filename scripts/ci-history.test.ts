import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { repositoryBaseline } from './ci-baseline.ts'
import { compare, refresh, snapshot } from './ci-history.ts'
import { recommendations } from './ci-recommendations.ts'

type Sample = {
  duration: number
  workflow?: string
  event?: string
  status?: string
  base?: string
  conclusion?: string
  integration?: string
  labels?: string[]
  workload?: string
  retry?: number
  missingRetry?: boolean
  feedback?: number
}

function replay(day: string, samples: Sample[]) {
  return repositoryReplay(day, samples).checks
}

function repositoryReplay(day: string, samples: Sample[]) {
  const time = (seconds: number) =>
    new Date(Date.parse(day) + seconds * 1000).toISOString()
  const runs = samples.map((sample, index) => ({
    id: index + 1,
    path: `.github/workflows/${sample.workflow ?? 'check'}.yml`,
    event:
      sample.event ?? (sample.workload === 'main' ? 'push' : 'pull_request'),
    status: sample.status ?? 'completed',
    head_branch: sample.workload === 'main' ? 'main' : 'private-topic',
    head_sha: 'a'.repeat(40),
    created_at: time(0),
    run_attempt: sample.retry ? 2 : 1,
  }))
  return repositoryBaseline(
    day,
    (path) => {
      if (path === `runs?created=${day}`)
        return [{ total_count: runs.length, workflow_runs: runs }]
      const id = Number(path.split('/')[1])
      const sample = samples[id - 1]
      assert.ok(sample)
      const job = {
        id,
        run_id: id,
        head_sha: 'a'.repeat(40),
        name: 'check',
        labels: sample.labels ?? ['ubuntu-latest'],
        created_at: time(1),
        started_at: time(5),
        completed_at: time(5 + sample.duration),
        conclusion: sample.conclusion ?? 'success',
        run_attempt: 1,
        steps: sample.feedback
          ? [
              {
                name: 'Run pnpm check',
                completed_at: time(5 + sample.feedback),
                conclusion: 'success',
              },
            ]
          : [],
      }
      const jobs = [job]
      if (sample.workload && sample.workload !== 'main')
        jobs.push({ ...job, id: 101, name: sample.workload })
      if (sample.retry && !sample.missingRetry)
        jobs.push({
          ...job,
          id: 102,
          run_attempt: 2,
          conclusion: 'success',
          created_at: time(999),
          started_at: time(1000),
          completed_at: time(1000 + sample.retry),
        })
      return [{ total_count: jobs.length, jobs }]
    },
    () => [],
    samples.flatMap(({ integration, base }, i) =>
      integration
        ? [
            {
              run: String(i + 1),
              attempt: 1,
              head: 'a'.repeat(40),
              base: (base ?? 'b').repeat(40),
              integration:
                integration.length === 1 ? integration.repeat(40) : integration,
            },
          ]
        : [],
    ),
  )
}

function history(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-history-'))
  t.after(() => rmSync(dir, { recursive: true }))
  return dir
}

function fullHistory(t: TestContext) {
  const dir = history(t)
  for (let i = 1; i <= 37; i++) {
    const day = new Date(Date.UTC(2026, 1, 8 - i)).toISOString().slice(0, 10)
    refresh(dir, replay(day, []))
  }
  return dir
}

test('all workflows cost runner time but only checks supply verified integrations', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  const samples = [
    { duration: 100, integration: 'd', workload: 'Compare static' },
    { duration: 100, integration: 'e', base: 'c', conclusion: 'failure' },
    { duration: 100, integration: 'd' },
    {
      duration: 30,
      workflow: 'suite',
      event: 'workflow_dispatch',
      conclusion: 'cancelled',
    },
    { duration: 100, event: 'schedule', retry: 15 },
  ]
  const complete = repositoryReplay(day, samples)
  const result = snapshot(dir, complete)
  assert.deepEqual(result.work, {
    checks: 400,
    scheduled: 115,
    other: 30,
    total: 545,
  })
  const ordinary = result.groups[0]
  assert.ok(ordinary)
  assert.equal(ordinary.verdict.median, 100)
  assert.equal(ordinary.runner.verifiedIntegrations, 2)
  assert.equal(ordinary.runner.perVerifiedIntegration, 200)
  const missing = repositoryReplay(
    day,
    samples.map((s) => ({ ...s, integration: undefined })),
  )
  assert.equal(
    snapshot(dir, missing).groups[0]?.runner.perVerifiedIntegration,
    null,
  )
  refresh(dir, complete.checks)
  assert.deepEqual(snapshot(dir, missing), result)
  const incomplete = repositoryReplay(
    day,
    samples.map((s) => ({ ...s, missingRetry: true })),
  )
  assert.deepEqual(snapshot(dir, incomplete).work, {
    ...result.work,
    scheduled: null,
    total: null,
  })
  assert.throws(
    () =>
      repositoryReplay(day, [
        { duration: 30, workflow: 'suite', status: 'in_progress' },
      ]),
    /Unfinished/,
  )
})

test('ordinary budgets need a complete week and enough verdicts for each rank, not a prior window', (t) => {
  for (const [n, median, tail, medianBudget, p95Budget] of [
    [100, 179, 299, 'below-trigger', 'below-trigger'],
    [100, 180, 300, 'below-trigger', 'below-trigger'],
    [100, 181, 300, 'optimize', 'below-trigger'],
    [100, 180, 301, 'below-trigger', 'optimize'],
    [99, 181, 301, 'optimize', 'insufficient-data'],
    [20, 181, 301, 'optimize', 'insufficient-data'],
    [19, 181, 301, 'insufficient-data', 'insufficient-data'],
  ] as const) {
    const dir = fullHistory(t)
    const rows = Array.from({ length: n }, (_, i) => ({
      duration: i < 6 ? tail : median,
    }))
    refresh(dir, replay('2026-02-07', rows))
    const report = () => compare(dir, '2026-02-08').groups[0]?.advisory
    assert.equal(report()?.medianBudget, medianBudget)
    assert.equal(report()?.p95Budget, p95Budget)
    rmSync(join(dir, '2026-02-01.json'))
    assert.equal(report()?.medianBudget, 'insufficient-data')
    assert.equal(report()?.p95Budget, 'insufficient-data')
  }
})

test('advice retains distinct triggers and counts recovery only in a fresh complete week', (t) => {
  const dir = fullHistory(t)
  const samples = (median: number, tail: number) =>
    Array.from({ length: 100 }, (_, i) => ({
      duration: i < 10 ? tail : median,
      integration: (median * 100 + i).toString(16).padStart(40, '0'),
    }))
  refresh(dir, replay('2026-01-31', samples(100, 100)))
  refresh(dir, replay('2026-02-01', samples(200, 400)))
  const first = compare(dir, '2026-02-08')
  refresh(dir, replay('2026-02-08', samples(80, 180)))
  const overlap = compare(dir, '2026-02-09')
  const gap = compare(dir, '2026-02-15')
  for (let i = 9; i <= 14; i++)
    refresh(dir, replay(`2026-02-${String(i).padStart(2, '0')}`, []))
  const fresh = compare(dir, '2026-02-15')
  const report = (history: (typeof first)[]) =>
    recommendations({ baselines: [], history })
  const incomplete = report([first, overlap, gap])
  assert.equal(incomplete.length, 4)
  assert.ok(incomplete.every((r) => !r.recovery.length))
  assert.throws(
    () =>
      report([{ ...first, recent: { ...first.recent, through: 'PRIVATE' } }]),
    /Invalid/,
  )
  const history = [fresh, first, first, overlap]
  const rows = report(history)
  assert.ok(rows.every((r) => r.lookup === 'incomplete'))
  assert.deepEqual(
    rows.map((r) => [
      r.cause,
      r.occurrences,
      r.first.seconds,
      r.recovery.map((m) => m.seconds),
    ]),
    [
      ['workIncrease', 1, 220, [90]],
      ['medianBudget', 1, 200, [80]],
      ['medianIncrease', 1, 200, [80]],
      ['p95Budget', 1, 400, [180]],
    ],
  )

  const issue = {
    number: 12,
    title: 'CI: ordinary/ubuntu-latest/verdict/medianIncrease',
    assignees: [{ id: 81 }],
  }
  const linked = recommendations({
    baselines: [],
    history,
    issues: { repository: 'to11ai/nigel', totalCount: 1, nodes: [issue] },
  })
  assert.deepEqual(
    linked,
    rows.map((row) => ({
      ...row,
      lookup: 'complete',
      unowned: row.cause !== 'medianIncrease',
      matches:
        row.cause === 'medianIncrease' ? [{ number: 12, owners: [81] }] : [],
    })),
  )
})

test('a median regression needs both a 20% rise and 15 seconds against a positive prior median', (t) => {
  for (const [before, after, expected] of [
    [100, 119.999, 'below-trigger'],
    [100, 120, 'optimize'],
    [50, 64.999, 'below-trigger'],
    [50, 65, 'optimize'],
    [75, 90, 'optimize'],
    [0, 30, 'insufficient-data'],
  ] as const) {
    const dir = fullHistory(t)
    refresh(dir, replay('2026-01-31', Array(20).fill({ duration: before })))
    refresh(dir, replay('2026-02-01', Array(20).fill({ duration: after })))
    const report = () => compare(dir, '2026-02-08').groups[0]?.advisory
    assert.equal(report()?.medianIncrease, expected)
    rmSync(join(dir, '2026-01-02.json'))
    assert.equal(report()?.medianIncrease, 'insufficient-data')
    assert.equal(report()?.medianBudget, 'below-trigger')
  }
})

test('cost uses all work per distinct integration, with a positive baseline and enough identities', (t) => {
  const samples = (n: number, duration: number) =>
    Array.from({ length: n }, (_, i) => ({
      duration,
      integration: i.toString(16).padStart(40, '0'),
    }))
  for (const [prior, current, expected] of [
    [
      samples(30, 100),
      [...samples(20, 100), { duration: 399.999, conclusion: 'cancelled' }],
      'below-trigger',
    ],
    [
      samples(30, 100),
      [...samples(20, 100), { duration: 400, conclusion: 'cancelled' }],
      'investigate',
    ],
    [samples(30, 0), samples(20, 100), 'insufficient-data'],
    [samples(19, 100), samples(20, 130), 'insufficient-data'],
    [
      samples(30, 100),
      [...samples(19, 130), { duration: 130, integration: '0' }],
      'insufficient-data',
    ],
    [
      samples(30, 100),
      [...samples(20, 130), { duration: 130 }],
      'insufficient-data',
    ],
    [
      samples(30, 100),
      [
        ...samples(20, 130),
        { duration: 130, integration: '1', retry: 10, missingRetry: true },
      ],
      'insufficient-data',
    ],
  ] as const) {
    const dir = fullHistory(t)
    refresh(dir, replay('2026-01-31', [...prior]))
    refresh(dir, replay('2026-02-01', [...current]))
    const report = () => compare(dir, '2026-02-08').groups[0]?.advisory
    assert.equal(report()?.workIncrease, expected)
    rmSync(join(dir, '2026-01-02.json'))
    assert.equal(report()?.workIncrease, 'insufficient-data')
  }
})

test('unknown runners and missing verdict times cannot support latency advice', (t) => {
  const dir = fullHistory(t)
  for (const [day, duration] of [
    ['2026-01-31', 100],
    ['2026-02-01', 200],
  ] as const) {
    const report = replay(day, [
      ...Array(20).fill({ duration, labels: [] }),
      ...Array(20).fill({ duration, workload: 'main' }),
      ...Array(20).fill({ duration }),
      { duration: -1 },
    ])
    refresh(dir, report)
  }
  const { groups } = compare(dir, '2026-02-08')
  assert.deepEqual(
    groups.map(({ workload, runnerClass, advisory }) => [
      workload,
      runnerClass,
      advisory.medianBudget,
      advisory.medianIncrease,
    ]),
    [
      ['ordinary', 'ubuntu-latest', 'insufficient-data', 'insufficient-data'],
      ['ordinary', 'unknown', 'insufficient-data', 'insufficient-data'],
      ['main', 'ubuntu-latest', 'not-applicable', 'optimize'],
    ],
  )
})

test('pool complete UTC days once, counting all work but each verified integration once per window', (t) => {
  const dir = history(t)
  const days = [
    replay('2026-01-01', [{ duration: 1000 }]),
    replay('2026-01-02', [{ duration: 300 }]),
    replay('2026-01-31', [{ duration: 200 }]),
    replay('2026-02-01', [
      { duration: 500, integration: 'c' },
      { duration: 10, conclusion: 'cancelled' },
    ]),
    replay('2026-02-03', []),
    replay(
      '2026-02-07',
      Array.from({ length: 19 }, (_, i) => ({
        duration: i + 1,
        integration: i ? 'd' : 'c',
      })),
    ),
    replay('2026-02-08', [{ duration: 900 }]),
  ]
  for (const day of days) refresh(dir, day)
  const result = compare(dir, '2026-02-08')
  for (const day of days.reverse()) refresh(dir, day)
  assert.deepEqual(compare(dir, '2026-02-08'), result)
  assert.deepEqual(result.recent.missingDates, [
    '2026-02-02',
    '2026-02-04',
    '2026-02-05',
    '2026-02-06',
  ])
  assert.equal(result.preceding.missingDates.length, 28)
  const group = result.groups[0]
  assert.ok(group)
  assert.equal(group.preceding.verdict.median, 250)
  assert.equal(group.preceding.runner.perVerifiedIntegration, null)
  assert.deepEqual(group.recent.verdict, {
    n: 20,
    unavailable: 1,
    median: 10.5,
    p95: 19,
  })
  assert.deepEqual(group.recent.availability, {
    eligible: 21,
    delivered: 20,
    missing: 1,
    rate: 20 / 21,
  })
  assert.equal(group.recent.runner.total, 700)
  assert.equal(group.recent.runner.verifiedIntegrations, 2)
  assert.equal(group.recent.runner.perVerifiedIntegration, 350)
})

test('history separates workloads and runner classes without copying private diagnostics', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  const report = replay(day, [
    { duration: 20, workload: 'extended' },
    { duration: 30, workload: 'main' },
    { duration: 40, workload: 'stress' },
    { duration: 50, labels: ['ubuntu-24.04'] },
    {
      duration: 60,
      labels: ['self-hosted', 'private-runner'],
      workload: 'Compare private-job',
    },
    { duration: 70, integration: 'c' },
  ])
  refresh(dir, { ...report, ...{ log: 'private-log', token: 'private-token' } })
  const saved = readFileSync(join(dir, `${day}.json`), 'utf8')
  assert.doesNotMatch(
    saved,
    /private-|a{40}|b{40}|c{40}|attempts|head_sha|comparisons/,
  )
  const { groups } = compare(dir, '2026-02-08')
  assert.deepEqual(
    groups.map((g) => [g.workload, g.runnerClass, g.recent.verdict.median]),
    [
      ['ordinary', 'ubuntu-latest', 70],
      ['ordinary', 'ubuntu-24.04', 50],
      ['ordinary', 'unknown', 60],
      ['extended', 'ubuntu-latest', 20],
      ['main', 'ubuntu-latest', 30],
      ['stress', 'ubuntu-latest', 40],
    ],
  )
})

test('a late retry replaces the day without clearing its first failure or losing known work on stale refresh', (t) => {
  const dir = history(t)
  const first = { duration: 140, conclusion: 'failure', integration: 'e' }
  const day = '2026-02-07'
  refresh(dir, replay(day, [first]))
  refresh(dir, replay(day, [{ ...first, retry: 60, integration: undefined }]))
  assert.throws(() => refresh(dir, replay(day, [first])), /Stale/)
  assert.throws(() => refresh(dir, replay(day, [])), /Stale/)
  assert.throws(
    () =>
      refresh(dir, replay(day, [{ ...first, retry: 60, integration: 'a' }])),
    /Stale/,
  )
  const group = compare(dir, '2026-02-08').groups[0]?.recent
  assert.ok(group)
  assert.equal(group.failures, 1)
  assert.equal(group.runs, 1)
  assert.equal(group.retrySeconds, 60)
  assert.equal(group.runner.perVerifiedIntegration, 200)
})

test('expired reports cannot erase the price of repeated integrations or hide a timeout', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  const first = { duration: 40, integration: 'c' }
  const timeout = { duration: 600, conclusion: 'timed_out' }
  refresh(dir, replay(day, [first, first, timeout]))
  refresh(dir, replay(day, [first, { duration: 40 }, timeout]))
  assert.throws(
    () =>
      refresh(
        dir,
        replay(day, [first, first, { ...timeout, conclusion: 'cancelled' }]),
      ),
    /Stale/,
  )
  const group = compare(dir, '2026-02-08').groups[0]?.recent
  assert.equal(group?.timeouts, 1)
  assert.equal(group?.runner.perVerifiedIntegration, 680)
})

test('another run gaining measurements cannot hide a lost retry or timing', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  const first = { duration: 40, retry: 50, integration: 'c', feedback: 30 }
  const second = { ...first, retry: 80, integration: 'd' }
  refresh(dir, replay(day, [first, { ...second, missingRetry: true }]))
  assert.throws(
    () => refresh(dir, replay(day, [{ ...first, missingRetry: true }, second])),
    /Stale/,
  )
  refresh(dir, replay(day, [first, second]))
  assert.throws(
    () =>
      refresh(dir, replay(day, [{ ...first, feedback: undefined }, second])),
    /Stale/,
  )
  assert.throws(
    () => refresh(dir, replay(day, [{ ...first, missingRetry: true }, second])),
    /Stale/,
  )
  const group = compare(dir, '2026-02-08').groups[0]?.recent
  assert.equal(group?.feedback.n, 2)
  assert.equal(group?.runner.total, 210)
  assert.equal(group?.retrySeconds, 130)
})

test('omitting a completed advisory job cannot make the saved work cheaper', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  const first = { duration: 40, integration: 'c' }
  const complete = { ...first, workload: 'Compare static' }
  refresh(dir, replay(day, [complete]))
  assert.throws(() => refresh(dir, replay(day, [first])), /Stale/)
  assert.throws(
    () => refresh(dir, replay(day, [{ ...first, retry: 60 }])),
    /Stale/,
  )
  assert.equal(compare(dir, '2026-02-08').groups[0]?.recent.runner.total, 80)
  refresh(dir, replay(day, [{ ...complete, retry: 60 }]))
  assert.equal(compare(dir, '2026-02-08').groups[0]?.recent.runner.total, 140)
})

test('another writer cannot replace the same date while its lock is held', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  refresh(dir, replay(day, [{ duration: 10 }]))
  mkdirSync(join(dir, `${day}.json.lock`))
  assert.throws(
    () => refresh(dir, replay(day, [{ duration: 10, retry: 20 }])),
    /EEXIST/,
  )
  refresh(dir, replay('2026-02-06', []))
  assert.equal(compare(dir, '2026-02-08').groups[0]?.recent.runner.total, 10)
})

test('refresh refuses an unfinished UTC day before collecting any inputs', (t) => {
  const dir = history(t)
  const day = '9999-12-31'
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          'scripts/ci-history.ts',
          'refresh',
          dir,
          day,
          join(dir, 'absent.json'),
        ],
        { stdio: 'pipe' },
      ),
    /Refresh only complete UTC days/,
  )
})

test('read permanent history offline after diagnostic expiry and refuse damaged days', (t) => {
  const dir = history(t)
  const day = '2026-02-07'
  refresh(dir, replay(day, [{ duration: 300, integration: 'c' }]))
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      ['scripts/ci-history.ts', 'compare', dir, '2026-02-08'],
      { encoding: 'utf8', env: { PATH: '' } },
    ),
  )
  assert.equal(result.groups[0].recent.runner.perVerifiedIntegration, 300)
  assert.equal(result.groups[0].preceding.availability.rate, null)
  assert.match(result.feedbackTiming, /proxy/)
  assert.throws(() => compare(dir, '2026-02-29'), /UTC date/)
  assert.throws(() => compare(dir, '9999-12-31'), /future/)
  assert.throws(
    () => refresh(dir, replay(new Date().toISOString().slice(0, 10), [])),
    /complete/,
  )
  const path = join(dir, `${day}.json`)
  writeFileSync(path, readFileSync(path, 'utf8').replace('300', '100'))
  assert.throws(() => compare(dir, '2026-02-08'), /Invalid history/)
  assert.throws(() => refresh(dir, replay(day, [])), /Invalid history/)
})
