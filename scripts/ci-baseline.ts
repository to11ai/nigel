import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export type Report = {
  run: string
  attempt: number
  head: string
  base: string
  integration: string
}

export type Run = {
  id: number
  event: string
  head_branch: string
  head_sha: string
  created_at: string
  run_attempt: number
}
type Step = {
  name: string
  started_at?: string
  completed_at: string
  conclusion: string | null
}
export type Job = Step & {
  id: number
  run_id?: number
  head_sha?: string
  created_at: string
  started_at: string
  run_attempt: number
  steps?: Step[]
}
type Page = { total_count: number; workflow_runs?: Run[]; jobs?: Job[] }

function pages(path: string): Page[] {
  return JSON.parse(
    execFileSync(
      'gh',
      [
        'api',
        '--paginate',
        '--slurp',
        `repos/{owner}/{repo}/actions/${path}&per_page=100`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    ),
  )
}

function annotations(id: number): string[] {
  const data: { path: string; message: string }[][] = JSON.parse(
    execFileSync(
      'gh',
      [
        'api',
        '--paginate',
        '--slurp',
        `repos/{owner}/{repo}/check-runs/${id}/annotations?per_page=100`,
      ],
      { encoding: 'utf8' },
    ),
  )
  return data
    .flat()
    .filter((item) => item.path === '.github')
    .map((item) => item.message)
}

function seconds(start: number, end: number) {
  return end >= start && Number.isFinite(end) ? (end - start) / 1000 : null
}

function total(values: (number | null)[]) {
  return values.reduce<number | null>(
    (sum, n) => (sum === null || n === null ? null : sum + n),
    0,
  )
}

function work(jobs: Job[]) {
  return total(
    jobs
      .filter((job) => job.conclusion !== 'skipped')
      .map((job) => {
        const end = Date.parse(job.completed_at)
        // Why: a failed-only rerun copies successful jobs with new ids but
        // their original execution ended before the copy was created.
        if (
          job.run_attempt > 1 &&
          job.conclusion === 'success' &&
          end < Date.parse(job.created_at)
        )
          return 0
        return seconds(Date.parse(job.started_at), end)
      }),
  )
}

export function outsideGate(job: Pick<Job, 'name'>) {
  return job.name.startsWith('Compare ') || job.name === 'crash'
}

function verification(step: Step) {
  return (
    step.name === 'Run pnpm check' ||
    step.name === 'Run pnpm test:crash' ||
    step.name === 'Run node scripts/extended.ts run' ||
    step.name === 'Verify static' ||
    step.name === 'Verify root and definitions' ||
    step.name === 'Verify engine project' ||
    step.name === 'Verify CLI publication'
  )
}

function comparison(run: Run, first: Job[]) {
  const created = Date.parse(run.created_at)
  const jobs = first.map((job) => {
    const start = Date.parse(job.started_at)
    const step = job.steps?.find(
      (step) =>
        step.conclusion !== 'skipped' &&
        (verification(step) || step.name === 'Affected engine tests'),
    )
    return {
      name: job.name,
      queue: seconds(created, start),
      setup: step?.started_at
        ? seconds(start, Date.parse(step.started_at))
        : null,
      runner: work([job]),
      result: step?.conclusion ?? null,
      feedback:
        step &&
        verification(step) &&
        (step.conclusion === 'success' || step.conclusion === 'failure')
          ? seconds(created, Date.parse(step.completed_at))
          : null,
    }
  })
  return { run: run.id, event: run.event, jobs }
}

export function measure(
  run: Run,
  all: Job[],
  first: Job[],
  messages: typeof annotations,
  report: Report | undefined,
) {
  const jobs = first.filter((job) => !outsideGate(job))
  const complete =
    new Set(all.map((job) => job.run_attempt)).size === run.run_attempt
  const earliest = (group: Job[]) =>
    Math.min(
      ...group.map((job) => Date.parse(job.started_at)).filter(Number.isFinite),
    )
  const start = earliest(jobs)
  const execution = earliest(first)
  const observations = first
    .flatMap((job) => {
      return (job.steps ?? []).flatMap((step) => {
        const failure = step.conclusion === 'failure'
        const substantive = verification(step)
        if (!failure && !(substantive && step.conclusion === 'success'))
          return []
        const elapsed = seconds(execution, Date.parse(step.completed_at))
        return elapsed === null
          ? []
          : [{ elapsed, source: job.name, failure, substantive }]
      })
    })
    .sort((a, b) => a.elapsed - b.elapsed)
  const feedback = observations.find((item) => item.substantive)
  const failure = observations.find((item) => item.failure)
  const cancelled = jobs.filter((job) => job.conclusion === 'cancelled')
  const reasons = cancelled.flatMap((job) => messages(job.id))
  const timeout =
    jobs.some((job) => job.conclusion === 'timed_out') ||
    reasons.some((message) =>
      message.startsWith('The job has exceeded the maximum execution time of '),
    )
  const superseded =
    !timeout &&
    reasons.some((message) =>
      /^Canceling since a higher priority waiting request for .+ exists$/.test(
        message,
      ),
    )
  const checks = jobs.filter((job) => job.name === 'check')
  const decided =
    checks.length > 0 &&
    jobs.every(
      (job) => job.conclusion === 'success' || job.conclusion === 'failure',
    )
  return {
    queue: seconds(Date.parse(run.created_at), start),
    feedbackQueue: seconds(Date.parse(run.created_at), execution),
    run: run.id,
    head: run.head_sha,
    base: report?.base ?? null,
    integration:
      report?.integration ?? (run.event === 'push' ? run.head_sha : null),
    feedback: feedback?.elapsed ?? null,
    feedbackSource: feedback?.source ?? null,
    firstFailure: failure?.elapsed ?? null,
    failureSource: failure?.source ?? null,
    verdict: decided
      ? seconds(
          start,
          Math.max(...checks.map((job) => Date.parse(job.completed_at))),
        )
      : null,
    cancelled: cancelled.length > 0,
    timeout,
    superseded,
    delivered: decided,
    failure: decided && checks.some((job) => job.conclusion === 'failure'),
    retries: run.run_attempt - 1,
    retrySeconds: complete
      ? work(all.filter((job) => job.run_attempt > 1))
      : null,
    cancelledSeconds: complete
      ? work(all.filter((job) => job.conclusion === 'cancelled'))
      : null,
    runner: complete ? work(all) : null,
  }
}

function distribution(samples: (number | null)[]) {
  const sorted = samples.filter((n) => n !== null).sort((a, b) => a - b)
  const n = sorted.length
  const lower = sorted[Math.floor((n - 1) / 2)]
  const upper = sorted[Math.floor(n / 2)]
  return {
    n,
    unavailable: samples.length - n,
    median:
      lower === undefined || upper === undefined ? null : (lower + upper) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1] ?? null,
  }
}

export function summary<T extends (ReturnType<typeof measure> | null)[]>(
  rows: T,
) {
  const eligible = rows.filter((row) => !row?.superseded)
  const verdicts = eligible.flatMap((row) =>
    row?.delivered ? [row.integration] : [],
  )
  const delivered = verdicts.length
  const integrations = new Set(verdicts)
  const verifiedIntegrations = integrations.has(null) ? null : integrations.size
  const work = rows.map((r) => r?.runner ?? null)
  const runnerSeconds = rows.length ? total(work) : null
  return {
    attempts: rows,
    runs: rows.length,
    superseded: rows.length - eligible.length,
    timeouts: rows.filter((row) => row?.timeout).length,
    unknownCancellations: eligible.filter(
      (row) => row?.cancelled && !row.timeout,
    ).length,
    availability: {
      eligible: eligible.length,
      delivered,
      missing: eligible.length - delivered,
      rate: eligible.length ? delivered / eligible.length : null,
    },
    cancelled: rows.filter((r) => r?.cancelled).length,
    failures: rows.filter((r) => r?.failure).length,
    retries: total(rows.map((r) => r?.retries ?? null)),
    retrySeconds: total(rows.map((r) => r?.retrySeconds ?? null)),
    cancelledSeconds: total(rows.map((r) => r?.cancelledSeconds ?? null)),
    queue: distribution(eligible.map((r) => r?.queue ?? null)),
    feedbackQueue: distribution(eligible.map((r) => r?.feedbackQueue ?? null)),
    feedback: distribution(eligible.map((r) => r?.feedback ?? null)),
    firstFailure: distribution(eligible.map((r) => r?.firstFailure ?? null)),
    verdict: distribution(eligible.map((r) => r?.verdict ?? null)),
    runner: {
      ...distribution(work),
      total: runnerSeconds,
      verifiedIntegrations,
      perVerifiedIntegration:
        runnerSeconds !== null && verifiedIntegrations
          ? runnerSeconds / verifiedIntegrations
          : null,
    },
  }
}

function collect<T extends Run | Job>(
  data: Page[],
  items: (page: Page) => T[] | undefined,
) {
  const rows = data.flatMap((page) => items(page) ?? [])
  if (
    !data.length ||
    data.some((page) => !items(page) || page.total_count !== rows.length) ||
    new Set(rows.map((row) => row.id)).size !== rows.length
  )
    throw new Error('Incomplete Actions pages')
  return rows
}

export function baseline(
  day: string,
  read = pages,
  messages: typeof annotations = () => [],
  reports: Report[] = [],
) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw new Error('Expected a UTC date: YYYY-MM-DD')
  const runs = collect(
    read(`workflows/check.yml/runs?created=${day}`),
    (page) => page.workflow_runs,
  )
  const byRun = new Map(reports.map((report) => [report.run, report]))
  if (byRun.size !== reports.length) throw new Error('Duplicate attempt report')
  const groups: Record<
    'ordinary' | 'extended' | 'main' | 'stress',
    ReturnType<typeof measure>[]
  > = { ordinary: [], extended: [], main: [], stress: [] }
  const comparisons = []
  for (const run of runs) {
    const jobs = collect(
      read(`runs/${run.id}/jobs?filter=all`),
      (page) => page.jobs,
    )
    const report = byRun.get(String(run.id))
    byRun.delete(String(run.id))
    if (
      !/^[a-f0-9]{40}$/.test(run.head_sha) ||
      !run.created_at.startsWith(`${day}T`) ||
      !Number.isFinite(Date.parse(run.created_at)) ||
      jobs.some(
        (job) =>
          job.run_id !== run.id ||
          job.head_sha !== run.head_sha ||
          !Number.isInteger(job.run_attempt) ||
          job.run_attempt < 1 ||
          job.run_attempt > run.run_attempt,
      ) ||
      (report &&
        (report.attempt !== 1 ||
          report.head !== run.head_sha ||
          !/^[a-f0-9]{40}$/.test(report.base) ||
          !/^[a-f0-9]{40}$/.test(report.integration) ||
          (run.event === 'push' && report.integration !== run.head_sha)))
    )
      throw new Error(`Stale Actions input for run ${run.id}`)
    const first = jobs.filter(
      (job) => job.run_attempt === 1 && job.conclusion !== 'skipped',
    )
    const row = measure(run, jobs, first, messages, report)
    if (first.some(outsideGate)) comparisons.push(comparison(run, first))
    const ran = (name: string) => first.some((job) => job.name === name)
    if (ran('stress')) groups.stress.push(row)
    else if (run.event === 'push' && run.head_branch === 'main')
      groups.main.push(row)
    else if (ran('extended')) groups.extended.push(row)
    else if (run.event === 'pull_request') groups.ordinary.push(row)
    else throw new Error(`Unknown check run ${run.id}`)
  }
  if (byRun.size) throw new Error('Stale attempt report outside sample')
  const ordinary = summary(groups.ordinary)
  const { median, p95 } = ordinary.verdict
  return {
    day,
    feedbackTiming:
      'Step completion proxy, not diagnostic or notification time',
    comparisons,
    ordinary,
    extended: summary(groups.extended),
    stress: summary(groups.stress),
    main: summary(groups.main),
    advisory: {
      feedbackWithin60: ordinary.feedback.n
        ? groups.ordinary.filter(
            (row) =>
              !row.superseded && row.feedback !== null && row.feedback <= 60,
          ).length
        : null,
      medianWithin180: median === null ? null : median <= 180,
      p95Within300: p95 === null ? null : p95 <= 300,
      availabilityAtLeast99:
        ordinary.availability.rate === null
          ? null
          : ordinary.availability.rate >= 0.99,
    },
  }
}

if (import.meta.main) {
  const reports = process.argv
    .slice(3)
    .map((path) => JSON.parse(readFileSync(path, 'utf8')))
  console.log(
    JSON.stringify(
      baseline(process.argv[2] ?? '', pages, annotations, reports),
      null,
      2,
    ),
  )
}
