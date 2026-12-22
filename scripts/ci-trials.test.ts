import assert from 'node:assert/strict'
import { test } from 'node:test'
import { trials } from './ci-trials.ts'

const pins = {
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  integration: 'c'.repeat(40),
  tree: 'd'.repeat(40),
}
const control = {
  runnerClass: 'ubuntu-latest',
  runtime: 'node-24.22.3',
  cache: 'cold',
  workers: 4,
  strategy: 'full',
}
const candidate = { ...control, strategy: 'balanced' }
const cases = ['root', 'database']

function sample(
  id: number,
  verdict: number,
  feedback: number,
  fault: string | null = null,
) {
  const side = id % 2 ? 'control' : 'candidate'
  const settings = side === 'control' ? control : candidate
  const time = (s: number) => new Date((id * 1000 + s) * 1000).toISOString()
  const conclusion = fault ? 'failure' : 'success'
  const run = {
    id,
    status: 'completed',
    conclusion,
    head_sha: pins.head,
    event: 'pull_request',
    head_branch: 'topic',
    created_at: time(-5),
    run_attempt: 1,
  }
  function job(
    n: number,
    name: string,
    start: number,
    end: number,
    result: string,
    step?: string,
  ) {
    return {
      id: id * 10 + n,
      run_id: id,
      head_sha: pins.head,
      run_attempt: 1,
      name,
      created_at: time(start),
      started_at: time(start),
      completed_at: time(end),
      conclusion: result,
      steps: step
        ? [{ name: step, completed_at: time(end - 2), conclusion: result }]
        : [],
    }
  }
  return {
    side,
    run,
    settings: { ...settings },
    fault,
    fresh: true,
    report: {
      ...pins,
      run: String(id),
      attempt: 1,
      workers: settings.workers,
      status: fault ? 'failed' : 'passed',
      exit: fault ? 1 : 0,
    },
    jobs: [
      job(1, 'ordinary', 0, verdict - 10, conclusion, 'Run pnpm check'),
      job(
        2,
        'check',
        verdict - 10,
        verdict,
        conclusion,
        'Verify ordinary and extended results',
      ),
      job(3, 'Compare static', 0, feedback + 2, 'success', 'Verify static'),
    ],
    ran: [...cases],
    failures: fault ? [fault] : [],
  }
}

function replay() {
  return {
    pins,
    variable: 'strategy',
    control,
    candidate,
    jobs: [
      { name: 'ordinary', step: 'Run pnpm check' },
      { name: 'check', step: 'Verify ordinary and extended results' },
      { name: 'Compare static', step: 'Verify static' },
    ],
    cases,
    repetitions: 2,
    faults: ['database'],
    samples: [
      sample(1, 200, 60),
      sample(2, 180, 50),
      sample(3, 220, 70),
      sample(4, 190, 60),
      sample(5, 120, 40, 'database'),
      sample(6, 110, 30, 'database'),
    ],
  }
}

test('fresh alternating checks report speed, availability, work and separate fault controls', () => {
  const result = trials(replay())
  assert.equal(result.recommendation, 'qualified')
  assert.deepEqual(result.control.verdict, {
    n: 2,
    unavailable: 0,
    median: 210,
    p95: 220,
  })
  assert.equal(result.candidate.feedback.median, 55)
  assert.equal(result.candidate.attempts[0]?.feedbackSource, 'Compare static')
  assert.equal(result.candidate.availability.rate, 1)
  assert.equal(result.control.runner.total, 554)
  assert.equal(result.candidate.runner.verifiedIntegrations, 1)
  assert.equal(result.candidate.runner.perVerifiedIntegration, 484)
  assert.equal(result.extraSeconds, -70)
  assert.deepEqual(result.observations[5]?.failures, ['database'])
})

test('a faster candidate cannot trade a missed injected failure for speed', () => {
  const input = replay()
  input.samples[5] = { ...sample(6, 50, 10), fault: 'database' }
  const result = trials(input)
  assert.equal(result.recommendation, 'rejected')
  assert.deepEqual(result.observations[5]?.missed, ['database'])
  assert.equal(result.observations[4]?.attempt?.failure, true)
  assert.equal(result.observations[5]?.attempt?.failure, false)
})

test('a planned advisory detector must fail its step even when the job continues', () => {
  const input = replay()
  const database = {
    name: 'Compare database',
    step: 'Verify engine project',
    detects: { database: 'success' },
  }
  const aggregate = {
    name: 'Compare verdict',
    step: 'Report advisory parallel verdict',
    detects: { database: 'success' },
  }
  input.jobs.push(database, aggregate)
  for (const row of input.samples) {
    const check = row.jobs[1]
    const staticJob = row.jobs[2]
    assert.ok(staticJob && check)
    for (const plan of [database, aggregate]) {
      const job = {
        ...staticJob,
        id: staticJob.id + row.jobs.length,
        name: plan.name,
        failures: row.fault ? [row.fault] : [],
        steps: staticJob.steps.map((step) => ({
          ...step,
          name: plan.step,
          conclusion: row.fault ? 'failure' : 'success',
        })),
      }
      if (plan === aggregate) {
        job.created_at = job.started_at = check.completed_at
        job.completed_at = new Date(
          Date.parse(check.completed_at) + 5000,
        ).toISOString()
        for (const step of job.steps) step.completed_at = job.completed_at
      }
      row.jobs.push(job)
    }
  }
  assert.equal(trials(input).recommendation, 'qualified')
  const check = input.samples[5]?.jobs[1]
  const verdict = input.samples[5]?.jobs[4]
  assert.ok(check && verdict)
  verdict.created_at = verdict.started_at = check.started_at
  assert.equal(trials(input).recommendation, 'inconclusive')
  verdict.created_at = verdict.started_at = check.completed_at
  const detector = input.samples[5]?.jobs[3]
  assert.ok(detector)
  const end = detector.completed_at
  detector.completed_at = verdict.completed_at
  assert.equal(trials(input).recommendation, 'inconclusive')
  detector.completed_at = end
  Reflect.deleteProperty(detector, 'failures')
  assert.equal(trials(input).recommendation, 'inconclusive')
  Object.assign(detector, { failures: ['root'] })
  const unrelated = trials(input)
  assert.equal(unrelated.recommendation, 'rejected')
  assert.ok(unrelated.reasons.some((reason) => reason.includes('root')))
  Object.assign(detector, { failures: ['database'] })
  database.detects.database = 'failure'
  assert.equal(trials(input).recommendation, 'rejected')
  for (const row of input.samples.slice(4)) {
    const job = row.jobs[3]
    assert.ok(job)
    job.conclusion = 'failure'
  }
  assert.equal(trials(input).recommendation, 'qualified')
  const step = input.samples[5]?.jobs[3]?.steps[0]
  assert.ok(step)
  step.conclusion = 'success'
  assert.equal(trials(input).recommendation, 'rejected')
})

test('reject a fully observed unexpected failure, including an unrelated advisory step', () => {
  const input = replay()
  input.samples[1] = { ...sample(2, 180, 50, 'root'), fault: null }
  const failed = trials(input)
  assert.equal(failed.recommendation, 'rejected')
  assert.equal(failed.candidate.failures, 1)
  assert.deepEqual(failed.gaps, [])
  Reflect.deleteProperty(input.samples[1], 'report')
  assert.equal(trials(input).recommendation, 'inconclusive')
  input.samples[1] = sample(2, 180, 50)
  const step = input.samples[5]?.jobs[2]?.steps[0]
  assert.ok(step)
  step.conclusion = 'failure'
  assert.equal(trials(input).recommendation, 'rejected')
})

test('an independent crash failure rejects a trial even when the full check passes', () => {
  const input = replay()
  const crash = { name: 'crash', step: 'Run pnpm test:crash' }
  input.jobs.push(crash)
  for (const row of input.samples) {
    const job = row.jobs[2]
    assert.ok(job)
    const conclusion = row.run.id === 2 ? 'failure' : 'success'
    if (conclusion === 'failure') row.run.conclusion = conclusion
    row.jobs.push({
      ...job,
      id: job.id + 1,
      name: crash.name,
      conclusion,
      steps: job.steps.map((step) => ({
        ...step,
        name: crash.step,
        conclusion,
      })),
    })
  }
  const result = trials(input)
  assert.equal(result.recommendation, 'rejected')
  assert.deepEqual(result.gaps, [])
  assert.equal(result.candidate.failures, 0)
  assert.ok(result.reasons.some((reason) => reason.includes('crash')))
})

test('only an extended job excluded by selection may be skipped', () => {
  const input = replay()
  const selection = {
    name: 'selection',
    step: 'Run node scripts/extended.ts select >> "$GITHUB_OUTPUT"',
  }
  input.jobs.push(selection)
  for (const row of input.samples) {
    const job = row.jobs[2]
    assert.ok(job)
    row.jobs.push({
      ...job,
      id: job.id + 1,
      name: selection.name,
      steps: job.steps.map((step) => ({ ...step, name: selection.step })),
    })
    row.jobs.push({
      ...job,
      id: job.id + 2,
      name: 'extended',
      conclusion: 'skipped',
      steps: [],
      completed_at: '',
    })
  }
  const result = trials(input)
  assert.equal(result.recommendation, 'qualified')
  assert.equal(result.candidate.runner.total, 598)
  const row = input.samples[1]
  const skipped = row?.jobs[4]
  assert.ok(row && skipped)
  skipped.name = 'crash'
  assert.equal(trials(input).recommendation, 'inconclusive')
  skipped.name = 'extended'
  const selected = row.jobs.splice(3, 1)
  assert.equal(trials(input).recommendation, 'inconclusive')
  row.jobs.push(...selected)
  input.jobs.push({
    name: 'extended',
    step: 'Run node scripts/extended.ts run',
  })
  assert.equal(trials(input).recommendation, 'inconclusive')
})

test('an inventory change alone disqualifies a faster candidate', () => {
  for (const ran of [['root'], [...cases, 'extra'], [...cases, 'database']]) {
    const input = replay()
    input.samples[1] = { ...sample(2, 180, 50), ran }
    assert.equal(trials(input).recommendation, 'rejected')
  }
})

test('compare every case, including failures unrelated to the planned injection', () => {
  const input = replay()
  input.samples[4]?.failures.push('root')
  input.samples[5]?.ran.splice(0, 1, 'other', 'database')
  const result = trials(input)
  assert.equal(result.recommendation, 'rejected')
  const row = result.observations[5]
  assert.deepEqual(row?.missed, ['root'])
  assert.deepEqual(row?.cases, {
    missing: ['root'],
    duplicate: ['database'],
    unexpected: ['other'],
  })
})

test('a claim needs repeated, ordered pairs, the planned fault and exactly one declared variable', () => {
  const input = replay()
  for (const changes of [
    { repetitions: 1, samples: input.samples.slice(2) },
    { samples: input.samples.slice(0, 4) },
    { faults: [], samples: input.samples.slice(0, 4) },
    { samples: input.samples.toReversed() },
    { samples: input.samples.with(1, sample(2, 180, 50, 'database')) },
    { samples: input.samples.with(3, sample(2, 190, 60)) },
    { samples: input.samples.with(0, sample(1, 1100, 50)) },
    { variable: 'workers' },
    { candidate: { ...candidate, runtime: 'node-26' } },
    { cases: [...cases, 'root'] },
  ])
    assert.equal(
      trials({ ...input, ...changes }).recommendation,
      'inconclusive',
    )
})

test('even matched stale checkouts, cached checks and drift within an arm cannot qualify', () => {
  for (const change of [
    { base: pins.head },
    { head: pins.integration },
    { integration: pins.tree },
    { tree: pins.base },
    { attempt: 2 },
    { run: '3' },
    { workers: 2 },
  ]) {
    const input = replay()
    for (const row of input.samples) Object.assign(row.report, change)
    assert.equal(trials(input).recommendation, 'inconclusive')
  }
  for (const change of [
    { runnerClass: 'large' },
    { cache: 'warm' },
    { runtime: '' },
    { workers: 1 },
    { strategy: 'other' },
  ]) {
    const input = replay()
    Object.assign(input.samples[3]?.settings ?? {}, change)
    assert.equal(trials(input).recommendation, 'inconclusive')
  }
  const input = replay()
  for (const row of input.samples) row.fresh = false
  assert.equal(trials(input).recommendation, 'inconclusive')
})

test('without job labels, matched settings still need a known runner class', () => {
  for (const runnerClass of ['ubuntu-24.04', 'unknown', 'large']) {
    const input = replay()
    input.control = { ...control, runnerClass }
    input.candidate = { ...candidate, runnerClass }
    for (const row of input.samples) row.settings.runnerClass = runnerClass
    assert.equal(
      trials(input).recommendation,
      runnerClass === 'ubuntu-24.04' ? 'qualified' : 'inconclusive',
    )
  }
})

test('hosted runner labels must agree with the matched settings', () => {
  const input = replay()
  for (const row of input.samples)
    for (const job of row.jobs)
      Object.assign(job, { labels: ['ubuntu-latest'] })
  assert.equal(trials(input).recommendation, 'qualified')
  const row = input.samples[1]
  assert.ok(row)
  const first = row.jobs[0]
  assert.ok(first)
  Object.assign(first, { labels: ['ubuntu-22.04'] })
  assert.equal(trials(input).recommendation, 'inconclusive')
  for (const job of row.jobs) Object.assign(job, { labels: ['ubuntu-22.04'] })
  assert.equal(trials(input).recommendation, 'inconclusive')
  for (const job of row.jobs) Reflect.deleteProperty(job, 'labels')
  assert.equal(trials(input).recommendation, 'inconclusive')
})

test('a verified restore can vary dependency cache state without reusing test results', () => {
  const input = replay()
  input.variable = 'cache'
  input.candidate = { ...control, cache: 'warm' }
  for (const row of input.samples)
    if (row.side === 'candidate') row.settings = input.candidate
  assert.equal(trials(input).recommendation, 'qualified')
})

test('keep cancellations, retries and first failures without claiming savings', () => {
  const input = replay()
  const row = sample(2, 180, 50)
  input.samples[1] = row
  const [ordinary, check] = row.jobs
  assert.ok(ordinary && check)
  ordinary.conclusion = 'cancelled'
  check.conclusion = 'failure'
  const result = trials(input)
  assert.equal(result.recommendation, 'inconclusive')
  assert.equal(result.candidate.availability.rate, 0.5)
  assert.equal(result.candidate.cancelledSeconds, 170)
  assert.equal(result.candidate.runner.total, 484)
  assert.equal(result.extraSeconds, null)

  const failed = sample(2, 180, 50, 'root')
  input.samples[1] = { ...failed, fault: null }
  failed.run.run_attempt = 2
  failed.jobs.push({
    ...ordinary,
    id: 29,
    run_attempt: 2,
    conclusion: 'success',
  })
  const retry = trials(input)
  assert.equal(retry.recommendation, 'inconclusive')
  assert.equal(retry.candidate.failures, 1)
  assert.equal(retry.candidate.retrySeconds, 170)
  assert.deepEqual(retry.observations[1]?.failures, ['root'])
})

test('a green aggregate cannot hide missing, duplicate, stale, late or failed work', () => {
  const row = sample(2, 180, 50)
  const [ordinary, check, advisory] = row.jobs
  assert.ok(ordinary && check && advisory)
  for (const jobs of [
    [ordinary, check],
    [ordinary, check, advisory, { ...advisory, id: 24 }],
    [ordinary, check, { ...advisory, id: 11 }],
    [ordinary, check, { ...advisory, run_id: 3 }],
    [ordinary, check, { ...advisory, head_sha: pins.base }],
    [ordinary, check, { ...advisory, conclusion: 'timed_out' }],
    [ordinary, check, { ...advisory, conclusion: 'cancelled' }],
    [ordinary, check, { ...advisory, completed_at: '' }],
    [ordinary, check, { ...advisory, steps: [] }],
    [
      ordinary,
      check,
      { ...advisory, steps: [...advisory.steps, ...advisory.steps] },
    ],
    [
      ordinary,
      check,
      {
        ...advisory,
        steps: [
          {
            name: 'Checkout',
            conclusion: 'success',
            completed_at: advisory.completed_at,
          },
        ],
      },
    ],
    [
      ordinary,
      check,
      {
        ...advisory,
        steps: advisory.steps.map((step) => ({
          ...step,
          conclusion: 'failure',
        })),
      },
    ],
    [{ ...ordinary, steps: [] }, check, advisory],
    [{ ...ordinary, completed_at: check.completed_at }, check, advisory],
    [ordinary, { ...check, conclusion: 'failure' }, advisory],
  ]) {
    const input = replay()
    input.samples[1] = { ...row, jobs }
    const result = trials(input)
    assert.notEqual(result.recommendation, 'qualified', JSON.stringify(jobs))
    assert.equal(result.control.failures, 0)
  }
})

test('a faster verdict must pay for overlapping work, even one additional second', () => {
  const input = replay()
  input.samples[1] = sample(2, 180, 120)
  assert.equal(trials(input).recommendation, 'qualified')
  input.samples[1] = sample(2, 180, 121)
  const costly = trials({ ...input, ...{ approved: true } })
  assert.equal(costly.extraSeconds, 1)
  assert.equal(costly.recommendation, 'rejected')
  assert.ok(costly.reasons.includes('additional runner work'))
  input.samples[1] = sample(2, 200, 60)
  input.samples[3] = sample(4, 220, 70)
  assert.deepEqual(trials(input).reasons, ['no faster median'])
})

test('a missing report or case record leaves the other failures visible', () => {
  for (const field of [
    'run',
    'report',
    'ran',
    'failures',
    'settings',
    'jobs',
  ]) {
    const input = replay()
    Reflect.deleteProperty(input.samples[3] ?? {}, field)
    const result = trials(input)
    assert.equal(result.recommendation, 'inconclusive')
    assert.deepEqual(result.observations[4]?.failures, ['database'])
  }
})

test('missing work cannot improve availability or reduce the reported total', () => {
  const input = replay()
  const row = input.samples[1]
  assert.ok(row)
  row.jobs.pop()
  const partial = trials(input)
  assert.equal(partial.candidate.availability.delivered, 2)
  assert.equal(partial.candidate.runner.total, null)
  row.run.conclusion = 'cancelled'
  Reflect.deleteProperty(row, 'jobs')
  const result = trials(input)
  assert.equal(result.recommendation, 'inconclusive')
  assert.deepEqual(result.candidate.availability, {
    eligible: 2,
    delivered: 1,
    missing: 1,
    rate: 0.5,
  })
  assert.equal(result.candidate.cancelled, 1)
  assert.equal(result.candidate.unknownCancellations, 1)
  assert.equal(result.candidate.feedback.unavailable, 1)
  assert.equal(result.candidate.runner.total, null)
  assert.equal(result.candidate.runner.perVerifiedIntegration, null)
})

test('an absent run leaves a hole in timing, availability and runner totals', () => {
  const input = replay()
  Reflect.deleteProperty(input.samples[1] ?? {}, 'run')
  const { candidate } = trials(input)
  assert.equal(candidate.runs, 2)
  assert.equal(candidate.availability.rate, 0.5)
  assert.equal(candidate.verdict.unavailable, 1)
  assert.equal(candidate.runner.total, null)
  assert.equal(candidate.runner.perVerifiedIntegration, null)
})

test('contradictory workflow outcomes and impossible timings cannot qualify', () => {
  for (const change of [
    { conclusion: 'cancelled' },
    { conclusion: 'failure' },
    { status: 'in_progress' },
  ]) {
    const input = replay()
    Object.assign(input.samples[1]?.run ?? {}, change)
    assert.equal(trials(input).recommendation, 'inconclusive')
  }
  for (const field of ['created_at', 'started_at']) {
    const input = replay()
    const job = input.samples[1]?.jobs[2]
    assert.ok(job)
    if (field === 'created_at') job.created_at = job.completed_at
    else Object.assign(job.steps[0] ?? {}, { started_at: job.completed_at })
    assert.equal(trials(input).recommendation, 'inconclusive')
  }
})

test('cancelled work retains the baseline distinction between supersessions and timeouts', () => {
  const input = replay()
  const row = sample(2, 180, 50)
  row.run.conclusion = 'cancelled'
  const job = row.jobs[0]
  assert.ok(job)
  job.conclusion = 'cancelled'
  const withReason = (reason: string) => {
    const cancelled = { ...row, annotations: { [job.id]: [reason] } }
    input.samples[1] = cancelled
    const result = trials(input)
    assert.equal(result.recommendation, 'inconclusive')
    return result.candidate
  }
  const superseded = withReason(
    'Canceling since a higher priority waiting request for check-pr-topic exists',
  )
  assert.equal(superseded.superseded, 1)
  assert.equal(superseded.availability.eligible, 1)
  assert.equal(superseded.runner.total, 484)
  const timeout = withReason(
    'The job has exceeded the maximum execution time of 10m0s',
  )
  assert.equal(timeout.timeouts, 1)
  assert.equal(timeout.availability.rate, 0.5)
  assert.equal(timeout.unknownCancellations, 0)
})
