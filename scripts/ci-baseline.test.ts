import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseline } from './ci-baseline.ts'

const day = '2026-12-14'
const time = (seconds: number) =>
  new Date(Date.parse(day) + seconds * 1000).toISOString()
const run = {
  id: 1,
  event: 'pull_request',
  head_branch: 'topic',
  created_at: time(0),
  run_attempt: 1,
}
function job(id: number, start: number, end: number, conclusion = 'success') {
  return {
    id,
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

test('missing steps and cancellations keep observed work without inventing feedback or a verdict', () => {
  const { ordinary } = baseline(day, (path) => {
    if (path.startsWith('workflows/'))
      return [
        { total_count: 2, workflow_runs: [run] },
        { total_count: 2, workflow_runs: [{ ...run, id: 2 }] },
      ]
    const cancelled = job(2, 9, 59, 'cancelled')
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
    const check = job(id, 1, id === 20 ? 501 : 44 + id)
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
  })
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
