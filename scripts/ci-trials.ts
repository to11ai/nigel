import { readFileSync } from 'node:fs'
import {
  type Job,
  measure,
  outsideGate,
  type Report,
  type Run,
  summary,
} from './ci-baseline.ts'

type Settings = {
  runnerClass: string
  runtime: string
  cache: string
  workers: number
  strategy: string
}
type Pins = Pick<Report, 'base' | 'head' | 'integration'> & { tree: string }
type Sample = {
  side: string
  run: Run & { status: string; conclusion: string | null }
  annotations?: Record<string, string[]>
  jobs?: Job[]
  report?: Report & Pins & { status: string; exit: number; workers: number }
  settings: Settings
  fresh: boolean
  fault: string | null
  ran: string[]
  failures: string[]
}
type Trial = {
  pins: Pins
  variable: string
  control: Settings
  candidate: Settings
  jobs: { name: string; step: string }[]
  cases: string[]
  repetitions: number
  faults: string[]
  samples: Sample[]
}

function inventory(expected: Set<string>, actual: string[]) {
  const seen = new Set<string>()
  const duplicate = new Set<string>()
  for (const id of actual) {
    if (seen.has(id)) duplicate.add(id)
    seen.add(id)
  }
  return {
    missing: [...expected].filter((id) => !seen.has(id)),
    unexpected: [...seen].filter((id) => !expected.has(id)),
    duplicate: [...duplicate],
  }
}

const fields = [
  'runnerClass',
  'runtime',
  'cache',
  'workers',
  'strategy',
] as const
const pins = ['base', 'head', 'integration', 'tree'] as const

function named(id: string) {
  return typeof id === 'string' && id.trim() !== ''
}

function valid(settings: Settings) {
  return (
    !!settings &&
    Object.keys(settings).length === fields.length &&
    named(settings.runnerClass) &&
    named(settings.runtime) &&
    named(settings.strategy) &&
    ['cold', 'warm'].includes(settings.cache) &&
    Number.isSafeInteger(settings.workers) &&
    settings.workers > 0
  )
}

function workGaps(
  sample: Sample & { jobs: Job[] },
  expected: Map<string, string>,
  ids: Set<number>,
) {
  const { run, report, jobs } = sample
  const gaps: string[] = []
  const check = jobs.find((job) => job.name === 'check')
  const failed = sample.failures?.length > 0
  if (
    report?.status !== (failed ? 'failed' : 'passed') ||
    report.exit !== (failed ? 1 : 0)
  )
    gaps.push('check report disagrees with cases')
  if (
    run.status !== 'completed' ||
    run.conclusion !== (failed ? 'failure' : 'success')
  )
    gaps.push(`unexpected workflow result: ${run.status}/${run.conclusion}`)
  if (run.run_attempt !== 1) gaps.push('retried run')
  for (const job of jobs) {
    if (
      !Number.isSafeInteger(job.id) ||
      job.id <= 0 ||
      ids.has(job.id) ||
      job.run_id !== run.id ||
      job.head_sha !== run.head_sha ||
      job.run_attempt !== 1
    )
      gaps.push(`${job.name}: stale or repeated job`)
    ids.add(job.id)
    const created = Date.parse(job.created_at)
    const start = Date.parse(job.started_at)
    const end = Date.parse(job.completed_at)
    if (
      !(
        Date.parse(run.created_at) <= created &&
        created <= start &&
        start <= end
      ) ||
      (check &&
        ['ordinary', 'selection', 'extended'].includes(job.name) &&
        end > Date.parse(check.started_at))
    )
      gaps.push(`${job.name}: invalid time`)
    const result =
      failed && ['ordinary', 'check'].includes(job.name) ? 'failure' : 'success'
    if (job.conclusion !== result) gaps.push(`${job.name}: ${job.conclusion}`)
    const required = expected.get(job.name)
    const steps = job.steps?.filter((step) => step.conclusion !== 'skipped')
    if (
      steps?.filter((step) => step.name === required).length !== 1 ||
      steps.some((step) => {
        const began =
          step.started_at === undefined ? start : Date.parse(step.started_at)
        const time = Date.parse(step.completed_at)
        return (
          !(start <= began && began <= time && time <= end) ||
          step.conclusion !== (step.name === required ? result : 'success')
        )
      })
    )
      gaps.push(`${job.name}: incomplete or unsuccessful step`)
  }
  return gaps
}

export function trials(trial: Trial) {
  const gaps: string[] = []
  const { repetitions, faults } = trial
  if (
    !Number.isSafeInteger(repetitions) ||
    repetitions < 2 ||
    trial.samples.length !== 2 * (repetitions + faults.length)
  )
    gaps.push('expected repeated pairs and fault controls')
  const changed = fields.filter(
    (key) => trial.control[key] !== trial.candidate[key],
  )
  if (
    !valid(trial.control) ||
    !valid(trial.candidate) ||
    trial.control.strategy !== 'full' ||
    changed.length !== 1 ||
    changed[0] !== trial.variable
  )
    gaps.push('expected only the declared variable to change')
  const expected = new Set(trial.cases)
  if (
    !expected.size ||
    expected.size !== trial.cases.length ||
    !trial.cases.every(named) ||
    !faults.length ||
    new Set(faults).size !== faults.length ||
    !faults.every((id) => expected.has(id))
  )
    gaps.push('invalid full inventory or fault plan')
  const expectedJobs = new Map(trial.jobs.map((job) => [job.name, job.step]))
  if (
    expectedJobs.get('ordinary') !== 'Run pnpm check' ||
    expectedJobs.get('check') !== 'Verify ordinary and extended results' ||
    expectedJobs.size !== trial.jobs.length ||
    !trial.jobs.every((job) => named(job.name) && named(job.step))
  )
    gaps.push('invalid job plan')
  const runs = new Set<number>()
  const ids = new Set<number>()
  let previousEnd = -Infinity
  const observations = trial.samples.map((sample, i) => {
    const { side, run, report, fault } = sample ?? {}
    const failures = Array.isArray(sample?.failures) ? sample.failures : null
    const ran = Array.isArray(sample?.ran) ? sample.ran : null
    if (!ran || !failures) gaps.push(`sample ${i + 1}: missing case evidence`)
    const cases = inventory(expected, ran ?? [])
    const problems: string[] = []
    if (Object.values(cases).some((ids) => ids.length))
      problems.push('case inventory differs')
    const full = side === 'candidate' ? trial.samples[i - 1]?.failures : []
    const detected = new Set(failures)
    const missed = Array.isArray(full)
      ? full.filter((id) => !detected.has(id))
      : []
    if (missed.length) problems.push('lost detection')
    if (
      fault === null
        ? failures?.length
        : failures?.length !== 1 || failures[0] !== fault
    )
      problems.push('unexpected case outcome')
    const evidence = { side, fault, failures, cases, missed, problems }
    if (!run) {
      gaps.push(`sample ${i + 1}: missing run`)
      return { ...evidence, attempt: null }
    }
    let jobs = sample.jobs
    if (
      !Array.isArray(jobs) ||
      jobs.some(
        (job) =>
          !named(job?.name) ||
          (job.steps != null &&
            (!Array.isArray(job.steps) ||
              job.steps.some((step) => !named(step?.name)))),
      )
    ) {
      gaps.push(`sample ${i + 1}: missing or malformed jobs`)
      jobs = []
    }
    const planned = i % 2 ? 'candidate' : 'control'
    const pair = Math.floor(i / 2)
    if (
      side !== planned ||
      fault !== (pair < repetitions ? null : faults[pair - repetitions])
    )
      gaps.push(`sample ${i + 1}: wrong side or fault`)
    if (
      !valid(sample.settings) ||
      fields.some((key) => sample.settings[key] !== trial[planned][key]) ||
      sample.fresh !== true ||
      report?.workers !== sample.settings.workers
    )
      gaps.push(`sample ${i + 1}: unmatched settings or reused results`)
    if (
      !Number.isSafeInteger(run.id) ||
      run.id <= 0 ||
      runs.has(run.id) ||
      run.event !== 'pull_request' ||
      run.head_sha !== trial.pins.head ||
      report?.run !== String(run.id) ||
      report.attempt !== 1 ||
      pins.some(
        (key) =>
          !/^[0-9a-f]{40}$/.test(trial.pins[key]) ||
          report[key] !== trial.pins[key],
      )
    )
      gaps.push(`sample ${i + 1}: stale or duplicate run`)
    runs.add(run.id)
    if (!(Date.parse(run.created_at) >= previousEnd))
      gaps.push(`sample ${i + 1}: overlapping or out of order`)
    previousEnd = Math.max(...jobs.map((job) => Date.parse(job.completed_at)))
    const first = jobs.filter(
      (job) => job.run_attempt === 1 && job.conclusion !== 'skipped',
    )
    const attempt = measure(
      run,
      jobs,
      first,
      (id) => {
        const messages = sample.annotations?.[id]
        return Array.isArray(messages) ? messages.filter(named) : []
      },
      report,
    )
    const diff = inventory(
      new Set(expectedJobs.keys()),
      first.map((job) => job.name),
    )
    for (const [kind, names] of Object.entries(diff)) {
      if (names.length) {
        gaps.push(`sample ${i + 1}: ${kind} jobs: ${names.join(', ')}`)
        attempt.runner = null
      }
    }
    if (diff.missing.some((name) => !outsideGate({ name }))) {
      attempt.delivered = false
      attempt.verdict = null
    }
    if (run.run_attempt === 1) {
      attempt.cancelled ||= run.conclusion === 'cancelled'
      attempt.timeout ||= run.conclusion === 'timed_out'
    }
    for (const gap of workGaps({ ...sample, jobs }, expectedJobs, ids))
      gaps.push(`sample ${i + 1}: ${gap}`)
    if (
      attempt.feedback === null ||
      attempt.verdict === null ||
      attempt.runner === null
    )
      gaps.push(`sample ${i + 1}: incomplete timing`)
    return { ...evidence, attempt }
  })
  const clean = (side: string) =>
    summary(
      observations
        .filter((row) => row.side === side && row.fault === null)
        .flatMap((row) => row.attempt ?? []),
    )
  const control = clean('control')
  const candidate = clean('candidate')
  const before = control.runner.perVerifiedIntegration
  const after = candidate.runner.perVerifiedIntegration
  const extraSeconds =
    gaps.length || before === null || after === null ? null : after - before
  const faster = (['feedback', 'verdict'] as const).some((metric) => {
    const a = control[metric].median
    const b = candidate[metric].median
    return a !== null && b !== null && b < a
  })
  const reasons = observations.flatMap((row, i) =>
    row.problems.map((problem) => `sample ${i + 1}: ${problem}`),
  )
  if (extraSeconds !== null) {
    if (!faster) reasons.push('no faster median')
    if (extraSeconds > 0) reasons.push('additional runner work')
  }
  const recommendation =
    extraSeconds === null
      ? 'inconclusive'
      : reasons.length
        ? 'rejected'
        : 'qualified'
  return {
    recommendation,
    control,
    candidate,
    extraSeconds,
    observations,
    gaps,
    reasons,
  }
}

if (import.meta.main) {
  const result = trials(JSON.parse(readFileSync(0, 'utf8')))
  console.log(JSON.stringify(result, null, 2))
  if (result.recommendation !== 'qualified') process.exitCode = 1
}
