import { readFileSync } from 'node:fs'
import {
  type Job,
  measure,
  outsideGate,
  type Report,
  type Run,
  runnerClasses,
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
type PlannedJob = {
  name: string
  step: string
  detects?: Record<string, string>
}
type ObservedJob = Job & { failures?: string[] }
type Sample = {
  side: string
  run: Run & { status: string; conclusion: string | null }
  annotations?: Record<string, string[]>
  jobs?: ObservedJob[]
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
  jobs: PlannedJob[]
  cases: string[]
  repetitions: number
  faults: string[]
  samples: Sample[]
}

export function inventory(expected: Set<string>, actual: string[]) {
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
    runnerClasses.some((label) => label === settings.runnerClass) &&
    settings.runnerClass !== 'unknown' &&
    named(settings.runtime) &&
    named(settings.strategy) &&
    ['cold', 'warm'].includes(settings.cache) &&
    Number.isSafeInteger(settings.workers) &&
    settings.workers > 0
  )
}

function workGaps(
  sample: Sample & { jobs: ObservedJob[] },
  expected: Map<string, PlannedJob>,
  ids: Set<number>,
  problems: string[],
) {
  const { run, report, jobs, fault } = sample
  const gaps: string[] = []
  const check = jobs.find((job) => job.name === 'check')
  const extended = jobs.find(
    (job) => job.name === 'extended' && job.conclusion !== 'skipped',
  )
  const verdict = jobs.find((job) => job.name === 'Compare verdict')
  const failed = sample.failures?.length > 0
  const split = expected.get('ordinary')?.step === 'Run ordinary checks'
  const ordinaryFailed = split
    ? !!fault && expected.get('ordinary')?.detects?.[fault] === 'failure'
    : failed
  if (
    report?.status !== (ordinaryFailed ? 'failed' : 'passed') ||
    report.exit !== (ordinaryFailed ? 1 : 0)
  )
    gaps.push('check report disagrees with cases')
  // Why: crash can fail the workflow independently of check. Only the
  // Compare jobs continue on error.
  const workflowFailed = jobs.some(
    (job) => !job.name.startsWith('Compare ') && job.conclusion === 'failure',
  )
  if (
    run.status !== 'completed' ||
    run.conclusion !== (workflowFailed ? 'failure' : 'success')
  )
    gaps.push(`unexpected workflow result: ${run.status}/${run.conclusion}`)
  if (run.run_attempt !== 1) gaps.push('retried run')
  let excluded = expected.has('selection') && !expected.has('extended')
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
    if (job.conclusion === 'skipped') {
      if (job.name !== 'extended' || !excluded || job.steps?.length)
        gaps.push(`${job.name}: unexpected skip`)
      excluded = false
      continue
    }
    const created = Date.parse(job.created_at)
    const start = Date.parse(job.started_at)
    const end = Date.parse(job.completed_at)
    if (
      !(
        Date.parse(run.created_at) <= created &&
        created <= start &&
        start <= end
      ) ||
      (extended &&
        job.name === 'selection' &&
        end > Date.parse(extended.started_at)) ||
      (check &&
        (['ordinary', 'selection', 'extended'].includes(job.name) ||
          (split && job.name === 'root')) &&
        end > Date.parse(check.started_at)) ||
      (verdict &&
        job !== verdict &&
        (job.name === 'check' ||
          (split && job.name === 'root') ||
          job.name.startsWith('Compare ')) &&
        end > Date.parse(verdict.started_at))
    )
      gaps.push(`${job.name}: invalid time`)
    const plan = expected.get(job.name)
    const detector =
      fault && plan?.detects && Object.hasOwn(plan.detects, fault)
        ? plan.detects[fault]
        : undefined
    if (
      (detector || job.failures !== undefined) &&
      !Array.isArray(job.failures)
    )
      gaps.push(`${job.name}: missing fault evidence`)
    else if (
      detector
        ? job.failures?.length !== 1 || job.failures[0] !== fault
        : job.failures?.length
    )
      problems.push(
        `${job.name}: unexpected failing cases: ${JSON.stringify(job.failures)}`,
      )
    const gateFailure =
      (failed && job.name === 'check') ||
      (ordinaryFailed && job.name === 'ordinary')
    const result = detector ?? (gateFailure ? 'failure' : 'success')
    if (job.conclusion !== result) {
      if (job.conclusion === 'failure' || job.conclusion === 'success')
        problems.push(`${job.name}: unexpected ${job.conclusion}`)
      else gaps.push(`${job.name}: ${job.conclusion}`)
    }
    const steps = job.steps?.filter((step) => step.conclusion !== 'skipped')
    if (steps?.filter((step) => step.name === plan?.step).length !== 1)
      gaps.push(`${job.name}: missing or repeated decisive step`)
    for (const step of steps ?? []) {
      const began =
        step.started_at === undefined ? start : Date.parse(step.started_at)
      const time = Date.parse(step.completed_at)
      if (
        !(start <= began && began <= time && time <= end) ||
        (step.conclusion !== 'success' && step.conclusion !== 'failure')
      )
        gaps.push(`${job.name}: incomplete step ${step.name}`)
      else if (
        step.conclusion !==
        (step.name === plan?.step && (gateFailure || detector)
          ? 'failure'
          : 'success')
      )
        problems.push(
          `${job.name}: unexpected ${step.conclusion} in ${step.name}`,
        )
    }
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
  const expectedJobs = new Map(trial.jobs.map((job) => [job.name, job]))
  const split = expectedJobs.get('ordinary')?.step === 'Run ordinary checks'
  if (
    (!split && expectedJobs.get('ordinary')?.step !== 'Run pnpm check') ||
    expectedJobs.get('check')?.step !==
      (split
        ? 'Verify ordinary, root and extended results'
        : 'Verify ordinary and extended results') ||
    (split &&
      (expectedJobs.get('root')?.step !== 'Verify root and definitions' ||
        !faults.every((fault) =>
          ['ordinary', 'root'].some(
            (name) => expectedJobs.get(name)?.detects?.[fault] === 'failure',
          ),
        ))) ||
    expectedJobs.size !== trial.jobs.length ||
    !trial.jobs.every(
      ({ name, step, detects }) =>
        named(name) &&
        named(step) &&
        (detects === undefined ||
          ((name.startsWith('Compare ') ||
            (split && ['ordinary', 'root'].includes(name))) &&
            detects &&
            typeof detects === 'object' &&
            !Array.isArray(detects) &&
            Object.entries(detects).every(
              ([id, result]) =>
                faults.includes(id) &&
                (name.startsWith('Compare ')
                  ? ['success', 'failure'].includes(result)
                  : result === 'failure'),
            ))),
    )
  )
    gaps.push('invalid job plan')
  const runs = new Set<number>()
  const ids = new Set<number>()
  const labeled = trial.samples.some(
    (sample) =>
      Array.isArray(sample?.jobs) &&
      sample.jobs.some(
        (job) => job?.conclusion !== 'skipped' && job?.labels !== undefined,
      ),
  )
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
    const executed = jobs.filter((job) => job.conclusion !== 'skipped')
    previousEnd = Math.max(
      ...executed.map((job) => Date.parse(job.completed_at)),
    )
    const first = executed.filter((job) => job.run_attempt === 1)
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
    if (labeled && attempt.runnerClass !== sample.settings?.runnerClass)
      gaps.push(`sample ${i + 1}: runner labels disagree with settings`)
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
    for (const gap of workGaps(
      { ...sample, jobs },
      expectedJobs,
      ids,
      problems,
    ))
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
        .map((row) => row.attempt),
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
