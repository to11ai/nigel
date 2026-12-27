import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseline, timeoutFlags } from './ci-baseline.ts'

const day = '2026-12-14'
const time = (seconds: number) =>
  new Date(Date.parse(day) + seconds * 1000).toISOString()
const run = {
  id: 1,
  event: 'pull_request',
  head_branch: 'topic',
  head_sha: 'a'.repeat(40),
  created_at: time(0),
  run_attempt: 1,
}
function job(id: number, start: number, end: number, conclusion = 'success') {
  return {
    id,
    run_id: run.id,
    head_sha: run.head_sha,
    name: 'check',
    run_attempt: 1,
    created_at: time(start - 1),
    started_at: time(start),
    completed_at: time(end),
    conclusion,
    steps: [
      {
        name: 'Run pnpm install',
        completed_at: time(start + 1),
        conclusion: 'success',
      },
      {
        name: 'Run pnpm check',
        completed_at: time(end - 3),
        conclusion,
      },
    ],
  }
}

test('comparison failures and delays do not change required timing or status', () => {
  const shadow = {
    ...job(2, 3, 240),
    name: 'Compare pure',
    steps: [
      {
        name: 'Verify engine project',
        started_at: time(15),
        completed_at: time(237),
        conclusion: 'failure',
      },
    ],
  }
  const { ordinary, comparisons } = baseline(day, (path) =>
    path.includes('/jobs')
      ? [{ total_count: 2, jobs: [job(1, 10, 210), shadow] }]
      : [{ total_count: 1, workflow_runs: [run] }],
  )
  assert.equal(ordinary.queue.median, 10)
  assert.equal(ordinary.verdict.median, 200)
  assert.equal(ordinary.failures, 0)
  assert.equal(ordinary.runner.total, 437)
  assert.deepEqual(comparisons[0]?.jobs[1], {
    name: 'Compare pure',
    queue: 3,
    setup: 12,
    runner: 237,
    result: 'failure',
    feedback: 237,
  })
})

test('an early setup failure is distinct from verification before the gate starts', () => {
  const jobs = [
    job(1, 90, 200),
    {
      ...job(2, 3, 10, 'failure'),
      name: 'Compare pure',
      steps: [
        { name: 'Checkout', completed_at: time(8), conclusion: 'failure' },
      ],
    },
    {
      ...job(3, 5, 70),
      name: 'Compare static',
      steps: [
        {
          name: 'Verify static',
          completed_at: time(64),
          conclusion: 'success',
        },
      ],
    },
  ]
  const { ordinary, advisory } = baseline(day, (path) =>
    path.includes('/jobs')
      ? [{ total_count: jobs.length, jobs }]
      : [{ total_count: 1, workflow_runs: [run] }],
  )
  assert.equal(ordinary.firstFailure.median, 5)
  assert.equal(ordinary.feedbackQueue.median, 3)
  assert.equal(ordinary.feedback.median, 61)
  assert.equal(advisory.feedbackWithin60, 0)
})

test('split verification times advisory feedback, assertion and final failure separately', () => {
  const jobs = [
    { ...job(1, 10, 170, 'failure'), name: 'ordinary' },
    { ...job(2, 170, 190, 'failure'), steps: [] },
    { ...job(3, 11, 22), name: 'selection', steps: [] },
    {
      ...job(4, 15, 73),
      name: 'Compare static',
      steps: [
        {
          name: 'Verify static',
          completed_at: time(70),
          conclusion: 'success',
        },
      ],
    },
    {
      ...job(5, 11, 30),
      name: 'Compare affected',
      steps: [
        {
          name: 'Affected engine tests',
          completed_at: time(25),
          conclusion: 'success',
        },
      ],
    },
    { ...job(6, 200, 320), name: 'extended', run_attempt: 2 },
  ]
  const { ordinary, advisory, comparisons } = baseline(day, (path) =>
    path.includes('/jobs')
      ? [{ total_count: jobs.length, jobs }]
      : [{ total_count: 1, workflow_runs: [{ ...run, run_attempt: 2 }] }],
  )
  assert.equal(ordinary.feedback.median, 60)
  assert.equal(ordinary.firstFailure.median, 157)
  assert.equal(ordinary.verdict.median, 180)
  assert.equal(ordinary.attempts[0]?.feedbackSource, 'Compare static')
  assert.equal(ordinary.attempts[0]?.failureSource, 'ordinary')
  assert.equal(comparisons[0]?.jobs[4]?.feedback, null)
  assert.equal(advisory.feedbackWithin60, 1)
})

test('required root work supplies feedback and a timeout prevents delivery', () => {
  const ordinary = {
    ...job(1, 10, 180),
    name: 'ordinary',
    steps: [
      {
        name: 'Run ordinary checks',
        completed_at: time(177),
        conclusion: 'success',
      },
    ],
  }
  const root = {
    ...job(2, 5, 190),
    name: 'root',
    steps: [
      {
        name: 'Verify root and definitions',
        completed_at: time(187),
        conclusion: 'success',
      },
    ],
  }
  const jobs = [ordinary, root, { ...job(3, 190, 200), steps: [] }]
  const replay = () =>
    baseline(day, (path) =>
      path.includes('/jobs')
        ? [{ total_count: jobs.length, jobs }]
        : [{ total_count: 1, workflow_runs: [run] }],
    )
  assert.equal(replay().ordinary.feedback.median, 172)
  assert.equal(replay().ordinary.verdict.median, 195)
  root.steps[0]!.completed_at = time(100)
  assert.equal(replay().ordinary.attempts[0]?.feedbackSource, 'root')
  root.conclusion = 'timed_out'
  assert.equal(replay().ordinary.availability.delivered, 0)
})

test('a missing aggregate gives no verdict and a short late aggregate includes the wait', () => {
  const jobs = [
    { ...job(1, 17, 25), name: 'selection', steps: [] },
    { ...job(2, 24, 410), name: 'ordinary' },
    {
      ...job(3, 7, 38),
      name: 'Compare static',
      steps: [
        {
          name: 'Verify static',
          completed_at: time(36),
          conclusion: 'success',
        },
      ],
    },
  ]
  const replay = () =>
    baseline(day, (path) =>
      path.includes('/jobs')
        ? [{ total_count: jobs.length, jobs }]
        : [{ total_count: 1, workflow_runs: [run] }],
    )
  const pending = replay()
  assert.equal(pending.ordinary.availability.missing, 1)
  assert.equal(pending.ordinary.feedback.median, 29)
  assert.equal(pending.ordinary.verdict.n, 0)
  jobs.push({ ...job(4, 415, 430), steps: [] })
  const finished = replay()
  assert.equal(finished.comparisons[0]?.jobs[3]?.runner, 15)
  assert.equal(finished.ordinary.verdict.median, 413)
  assert.equal(finished.advisory.p95Within300, false)
})

test('the separate crash suite supplies feedback and work without deciding the gate', () => {
  for (const conclusion of ['success', 'failure', 'cancelled']) {
    const crash = {
      ...job(1, 3, 230, conclusion),
      name: 'crash',
      steps: [
        { name: 'Run pnpm test:crash', completed_at: time(43), conclusion },
      ],
    }
    const { ordinary, comparisons } = baseline(day, (path) =>
      path.includes('/jobs')
        ? [{ total_count: 2, jobs: [crash, job(2, 10, 210)] }]
        : [{ total_count: 1, workflow_runs: [run] }],
    )
    assert.equal(ordinary.queue.median, 10)
    assert.equal(ordinary.verdict.median, 200)
    assert.equal(ordinary.availability.delivered, 1)
    assert.equal(ordinary.failures, 0)
    assert.equal(ordinary.runner.total, 427)
    assert.equal(
      ordinary.firstFailure.median,
      conclusion === 'failure' ? 40 : null,
    )
    assert.equal(
      ordinary.attempts[0]?.feedbackSource,
      conclusion === 'cancelled' ? 'check' : 'crash',
    )
    assert.equal(
      comparisons[0]?.jobs[0]?.feedback,
      conclusion === 'cancelled' ? null : 43,
    )
  }
})

test('overlapping jobs count twice for work but only once for elapsed time', () => {
  const { ordinary } = baseline(day, (path) =>
    path.includes('/jobs')
      ? [
          { total_count: 2, jobs: [job(1, 10, 210)] },
          { total_count: 2, jobs: [job(2, 20, 60)] },
        ]
      : [{ total_count: 1, workflow_runs: [run] }],
  )
  assert.equal(ordinary.queue.median, 10)
  assert.equal(ordinary.feedback.median, 47)
  assert.equal(ordinary.verdict.median, 200)
  assert.equal(ordinary.runner.total, 240)
})

test('a passing retry adds work but cannot replace the first failure', () => {
  const first = job(1, 3, 203, 'failure')
  const { ordinary } = baseline(day, (path) =>
    path.includes('filter=all')
      ? [
          {
            total_count: 2,
            jobs: [{ ...job(2, 600, 720), run_attempt: 2 }, first],
          },
        ]
      : [{ total_count: 1, workflow_runs: [{ ...run, run_attempt: 2 }] }],
  )
  assert.equal(ordinary.verdict.median, 200)
  assert.equal(ordinary.failures, 1)
  assert.equal(ordinary.retries, 1)
  assert.equal(ordinary.retrySeconds, 120)
  assert.equal(ordinary.runner.total, 320)
})

test('a failed-only rerun copies a success but simultaneous executions both count', () => {
  const passed = job(1, 5, 45)
  const jobs = [
    { ...passed, id: 4, run_attempt: 2, created_at: time(80) },
    { ...job(5, 85, 100), run_attempt: 2 },
    passed,
    job(2, 5, 45),
    job(3, 5, 65, 'failure'),
  ]
  const { ordinary } = baseline(day, (path) =>
    path.includes('filter=all')
      ? [{ total_count: jobs.length, jobs }]
      : [{ total_count: 1, workflow_runs: [{ ...run, run_attempt: 2 }] }],
  )
  assert.equal(ordinary.retrySeconds, 15)
  assert.equal(ordinary.runner.total, 155)
})

test('cancelled and repeated work counts against distinct first-attempt verdicts', () => {
  const runs = [
    { ...run, run_attempt: 2 },
    ...[2, 3, 4].map((id) => ({ ...run, id })),
  ]
  const jobs = [
    job(1, 3, 618, 'cancelled'),
    { ...job(2, 3, 103), name: 'Compare static' },
    { ...job(3, 700, 1110), run_attempt: 2 },
    { ...job(4, 700, 720, 'cancelled'), name: 'Compare root', run_attempt: 2 },
    { ...job(5, 1200, 1300), run_id: 2 },
    { ...job(6, 1400, 1500), run_id: 3 },
    { ...job(7, 1600, 1650, 'failure'), run_id: 4 },
  ]
  const { ordinary } = baseline(
    day,
    (path) => {
      if (path.startsWith('workflows/'))
        return [{ total_count: runs.length, workflow_runs: runs }]
      const sample = jobs.filter(
        (job) => path === `runs/${job.run_id}/jobs?filter=all`,
      )
      return [{ total_count: sample.length, jobs: sample }]
    },
    undefined,
    ['e', 'c', 'c', 'd'].map((merge, index) => ({
      run: String(index + 1),
      attempt: 1,
      head: run.head_sha,
      base: 'b'.repeat(40),
      integration: merge.repeat(40),
    })),
  )
  assert.equal(ordinary.availability.delivered, 3)
  assert.equal(ordinary.retrySeconds, 430)
  assert.equal(ordinary.cancelledSeconds, 635)
  assert.equal(ordinary.runner.total, 1395)
  assert.equal(ordinary.runner.verifiedIntegrations, 2)
  assert.equal(ordinary.runner.perVerifiedIntegration, 697.5)
})

test('a missing merge identity leaves the denominator unknown even with another verified merge', () => {
  const { ordinary } = baseline(
    day,
    (path) => {
      if (path.startsWith('workflows/'))
        return [{ total_count: 2, workflow_runs: [run, { ...run, id: 2 }] }]
      const id = Number(path.split('/')[1])
      return [{ total_count: 1, jobs: [{ ...job(id, 1, 51), run_id: id }] }]
    },
    undefined,
    [
      {
        run: '1',
        attempt: 1,
        head: run.head_sha,
        base: 'b'.repeat(40),
        integration: 'c'.repeat(40),
      },
    ],
  )
  assert.equal(ordinary.runner.total, 100)
  assert.equal(ordinary.runner.verifiedIntegrations, null)
  assert.equal(ordinary.runner.perVerifiedIntegration, null)
})

test('missing steps and cancellations keep observed work without inventing feedback or a verdict', () => {
  const { ordinary } = baseline(day, (path) => {
    if (path.startsWith('workflows/'))
      return [
        { total_count: 2, workflow_runs: [run] },
        { total_count: 2, workflow_runs: [{ ...run, id: 2 }] },
      ]
    const cancelled = { ...job(2, 9, 59, 'cancelled'), run_id: 2 }
    return [
      {
        total_count: 1,
        jobs: [
          path.startsWith('runs/1/')
            ? { ...job(1, 5, 105), steps: undefined }
            : cancelled,
        ],
      },
    ]
  })
  assert.equal(ordinary.cancelled, 1)
  assert.deepEqual(ordinary.feedback, {
    n: 0,
    unavailable: 2,
    median: null,
    p95: null,
  })
  assert.equal(ordinary.verdict.median, 100)
  assert.equal(ordinary.runner.total, 150)
  assert.equal(ordinary.queue.median, 7)
})

test('only ordinary PRs count towards the advisory targets', () => {
  const runs = Array.from({ length: 20 }, (_, i) => ({ ...run, id: i + 1 }))
  runs.push(
    { ...run, id: 21, event: 'push', head_branch: 'main' },
    { ...run, id: 22 },
  )
  const result = baseline(day, (path) => {
    if (path.startsWith('workflows/'))
      return [{ total_count: runs.length, workflow_runs: runs }]
    const id = Number(path.split('/')[1])
    const check = { ...job(id, 1, id === 20 ? 501 : 44 + id), run_id: id }
    if (id === 22) check.name = 'extended'
    return [{ total_count: 1, jobs: [check] }]
  })
  assert.equal(result.main.runs, 1)
  assert.equal(result.extended.runs, 1)
  assert.deepEqual(result.ordinary.verdict, {
    n: 20,
    unavailable: 0,
    median: 53.5,
    p95: 62,
  })
  assert.deepEqual(result.advisory, {
    feedbackWithin60: 19,
    medianWithin180: true,
    p95Within300: true,
    availabilityAtLeast99: true,
  })
})

test('only confirmed supersession leaves the denominator, even at the timeout boundary', () => {
  const runs = Array.from({ length: 5 }, (_, i) => ({ ...run, id: i + 1 }))
  const result = baseline(
    day,
    (path) => {
      if (path.startsWith('workflows/'))
        return [{ total_count: 5, workflow_runs: runs }]
      const id = Number(path.split('/')[1])
      const check = {
        ...job(id, 4, 604, id === 1 ? 'failure' : 'cancelled'),
        run_id: id,
      }
      if (id === 5) check.name = 'stress'
      return [{ total_count: 1, jobs: [check] }]
    },
    (id) =>
      id === 2
        ? ['The job has exceeded the maximum execution time of 10m0s']
        : id === 3
          ? [
              'Canceling since a higher priority waiting request for check-pr-topic exists',
              'The operation was canceled.',
            ]
          : ['The operation was canceled.'],
  )
  assert.equal(result.stress.runs, 1)
  assert.equal(result.ordinary.timeouts, 1)
  assert.deepEqual(
    timeoutFlags([result]).map((flag) => [flag.run, flag.at]),
    [[2, time(604)]],
  )
  assert.equal(result.ordinary.superseded, 1)
  assert.equal(result.ordinary.queue.n, 3)
  assert.equal(result.ordinary.runner.n, 4)
  assert.equal(result.ordinary.unknownCancellations, 1)
  assert.deepEqual(result.ordinary.availability, {
    eligible: 3,
    delivered: 1,
    missing: 2,
    rate: 1 / 3,
  })
  assert.equal(result.ordinary.verdict.median, 600)
  assert.equal(result.advisory.availabilityAtLeast99, false)
  assert.equal(result.main.availability.rate, null)
})

test('a failed aggregate after a required timeout supplies no verdict', () => {
  const jobs = [
    { ...job(1, 4, 604, 'timed_out'), name: 'ordinary' },
    job(2, 610, 620, 'failure'),
  ]
  const report = baseline(day, (path) =>
    path.includes('/jobs')
      ? [{ total_count: 2, jobs }]
      : [{ total_count: 1, workflow_runs: [run] }],
  )
  const { ordinary } = report
  assert.equal(ordinary.failures, 0)
  assert.equal(ordinary.availability.delivered, 0)
  assert.equal(ordinary.verdict.n, 0)
  assert.deepEqual(timeoutFlags([report]), [
    {
      workload: 'ordinary',
      runnerClass: 'unknown',
      run: 1,
      at: time(604),
      count24h: null,
      investigate: false,
    },
  ])
  assert.equal(ordinary.runner.total, 610)
  assert.equal(ordinary.runner.verifiedIntegrations, 0)
  assert.equal(ordinary.runner.perVerifiedIntegration, null)
})

test('only distinct confirmed first attempts in the trailing 24 hours count, even across midnight', () => {
  function sample(date: string, ids: number[]) {
    const runs = ids.map((id) => ({
      ...run,
      id,
      created_at: `${date}T00:00:00Z`,
      run_attempt: id === 1 ? 2 : 1,
    }))
    return baseline(
      date,
      (path) => {
        if (path.startsWith('workflows/'))
          return [{ total_count: runs.length, workflow_runs: runs }]
        const id = Number(path.split('/')[1])
        const end = id === 1 ? 610 : 86400 + 600 + id
        const check = {
          ...job(
            id,
            end - 600,
            end,
            id === 2 || id === 3 ? 'cancelled' : 'timed_out',
          ),
          run_id: id,
          name: id === 4 ? 'extended' : 'check',
          labels: [id === 5 ? 'ubuntu-24.04' : 'ubuntu-latest'],
        }
        if (id === 6) check.completed_at = ''
        const jobs = [check]
        if (id === 1)
          jobs.push({ ...check, id: 20, run_attempt: 2, conclusion: 'success' })
        if (id === 3)
          jobs.push({
            ...check,
            id: 30,
            name: 'ordinary',
            conclusion: 'timed_out',
          })
        return [{ total_count: jobs.length, jobs }]
      },
      (id) =>
        id === 3
          ? ['The job has exceeded the maximum execution time of 10m0s']
          : [],
    )
  }
  const first = sample(day, [1])
  const next = sample('2026-12-15', [11, 10, 6, 5, 4, 3, 2])
  const flags = timeoutFlags([next, first])
  assert.deepEqual(
    flags
      .sort((a, b) => a.run - b.run)
      .map((f) => [f.run, f.count24h, f.investigate]),
    [
      [1, 1, false],
      [3, 2, false],
      [4, 1, false],
      [5, 1, false],
      [6, null, false],
      [10, 3, true],
      [11, 3, true],
    ],
  )
  assert.throws(() => timeoutFlags([first, first]), /Duplicate/)
})

test('a missing advisory duration prevents pricing a verified push', () => {
  const push = { ...run, event: 'push', head_branch: 'main' }
  const jobs = [
    job(1, 5, 105),
    { ...job(2, 5, 45, 'cancelled'), name: 'Compare pure', completed_at: '' },
  ]
  const { main } = baseline(day, (path) =>
    path.includes('/jobs')
      ? [{ total_count: jobs.length, jobs }]
      : [{ total_count: 1, workflow_runs: [push] }],
  )
  assert.equal(main.runner.verifiedIntegrations, 1)
  assert.equal(main.cancelledSeconds, null)
  assert.equal(main.runner.total, null)
  assert.equal(main.runner.perVerifiedIntegration, null)
})

test('missing attempts and absent cohorts have no measured runner total', () => {
  const { ordinary, extended } = baseline(day, (path) =>
    path.startsWith('workflows/')
      ? [{ total_count: 1, workflow_runs: [{ ...run, run_attempt: 2 }] }]
      : [{ total_count: 1, jobs: [{ ...job(2, 70, 130), run_attempt: 2 }] }],
  )
  assert.equal(ordinary.queue.n, 0)
  assert.equal(ordinary.feedback.n, 0)
  assert.equal(ordinary.verdict.n, 0)
  assert.equal(ordinary.runner.total, null)
  assert.equal(extended.runner.total, null)
})

test('the attempt report supplies the merge identity, never a retry or stale job', () => {
  const report = {
    run: '1',
    attempt: 1,
    head: run.head_sha,
    base: 'b'.repeat(40),
    integration: 'c'.repeat(40),
  }
  const read =
    (head = run.head_sha) =>
    (path: string) =>
      path.includes('/jobs')
        ? [
            {
              total_count: 1,
              jobs: [{ ...job(1, 10, 100), run_id: 1, head_sha: head }],
            },
          ]
        : [{ total_count: 1, workflow_runs: [run] }]
  assert.equal(
    baseline(day, read(), undefined, [report]).ordinary.attempts[0]
      ?.integration,
    report.integration,
  )
  assert.equal(baseline(day, read()).ordinary.attempts[0]?.integration, null)
  assert.throws(
    () => baseline(day, read(), undefined, [report, report]),
    /Duplicate/,
  )
  assert.throws(() => baseline(day, read(report.base)), /Stale/)
  assert.throws(
    () =>
      baseline(day, (path) =>
        path.includes('/jobs')
          ? [
              {
                total_count: 1,
                jobs: [{ ...job(1, 10, 100), run_id: undefined }],
              },
            ]
          : [{ total_count: 1, workflow_runs: [run] }],
      ),
    /Stale/,
  )
  for (const stale of [{ attempt: 2 }, { head: report.base }, { run: '2' }])
    assert.throws(
      () => baseline(day, read(), undefined, [{ ...report, ...stale }]),
      /Stale/,
    )
})

test('incomplete or repeated pages cannot produce a partial sample', () => {
  const page = { total_count: 2, workflow_runs: [run] }
  assert.throws(() => baseline(day, () => [page]), /Incomplete/)
  assert.throws(() => baseline(day, () => [page, page]), /Incomplete/)
  assert.throws(
    () =>
      baseline(day, (path) =>
        path.startsWith('runs/')
          ? [{ total_count: 2, jobs: [job(1, 1, 3)] }]
          : [{ ...page, total_count: 1 }],
      ),
    /Incomplete/,
  )
})
