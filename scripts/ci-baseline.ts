import { execFileSync } from 'node:child_process'

type Run = {
  id: number
  event: string
  head_branch: string
  created_at: string
  run_attempt: number
}
type Step = {
  name: string
  started_at?: string
  completed_at: string
  conclusion: string | null
}
type Job = Step & {
  id: number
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

function comparison(run: Run, all: Job[]) {
  const created = Date.parse(run.created_at)
  const jobs = all
    .filter((job) => job.run_attempt === 1 && job.conclusion !== 'skipped')
    .map((job) => {
      const start = Date.parse(job.started_at)
      const step = job.steps?.find(
        (step) =>
          step.conclusion !== 'skipped' &&
          (step.name === 'Run pnpm check' ||
            step.name.startsWith('Verify ') ||
            step.name === 'Affected engine tests'),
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
          (step.conclusion === 'success' || step.conclusion === 'failure')
            ? seconds(created, Date.parse(step.completed_at))
            : null,
      }
    })
  return { run: run.id, event: run.event, jobs }
}

function measure(run: Run, all: Job[]) {
  const jobs = all.filter(
    (job) =>
      job.run_attempt === 1 &&
      job.conclusion !== 'skipped' &&
      !job.name.startsWith('Compare '),
  )
  const complete =
    new Set(all.map((job) => job.run_attempt)).size === run.run_attempt
  const start = Math.min(...jobs.map((job) => Date.parse(job.started_at)))
  const feedback = Math.min(
    ...jobs.flatMap(
      (job) =>
        job.steps
          ?.filter(
            (step) =>
              step.conclusion === 'failure' ||
              (step.name === 'Run pnpm check' && step.conclusion === 'success'),
          )
          .map((step) => Date.parse(step.completed_at)) ?? [],
    ),
  )
  const decided = jobs.every(
    (job) => job.conclusion === 'success' || job.conclusion === 'failure',
  )
  return {
    queue: seconds(Date.parse(run.created_at), start),
    feedback: seconds(start, feedback),
    verdict: decided
      ? seconds(
          start,
          Math.max(...jobs.map((job) => Date.parse(job.completed_at))),
        )
      : null,
    cancelled: jobs.some((job) => job.conclusion === 'cancelled'),
    failure: jobs.some((job) => job.conclusion === 'failure'),
    retries: run.run_attempt - 1,
    retrySeconds: complete
      ? work(all.filter((job) => job.run_attempt > 1))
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

function summary(rows: ReturnType<typeof measure>[]) {
  return {
    runs: rows.length,
    cancelled: rows.filter((r) => r.cancelled).length,
    failures: rows.filter((r) => r.failure).length,
    retries: total(rows.map((r) => r.retries)),
    retrySeconds: total(rows.map((r) => r.retrySeconds)),
    queue: distribution(rows.map((r) => r.queue)),
    feedback: distribution(rows.map((r) => r.feedback)),
    verdict: distribution(rows.map((r) => r.verdict)),
    runner: {
      ...distribution(rows.map((r) => r.runner)),
      total: rows.length ? total(rows.map((r) => r.runner)) : null,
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

export function baseline(day: string, read = pages) {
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
  const groups: Record<
    'ordinary' | 'extended' | 'main',
    ReturnType<typeof measure>[]
  > = { ordinary: [], extended: [], main: [] }
  const comparisons = []
  for (const run of runs) {
    const jobs = collect(
      read(`runs/${run.id}/jobs?filter=all`),
      (page) => page.jobs,
    )
    const row = measure(run, jobs)
    if (jobs.some((job) => job.name.startsWith('Compare ')))
      comparisons.push(comparison(run, jobs))
    if (run.event === 'push' && run.head_branch === 'main')
      groups.main.push(row)
    else if (
      jobs.some(
        (job) => job.name === 'extended' && job.conclusion !== 'skipped',
      )
    )
      groups.extended.push(row)
    else if (run.event === 'pull_request') groups.ordinary.push(row)
    else throw new Error(`Unknown check run ${run.id}`)
  }
  const ordinary = summary(groups.ordinary)
  const { median, p95 } = ordinary.verdict
  return {
    day,
    comparisons,
    ordinary,
    extended: summary(groups.extended),
    main: summary(groups.main),
    advisory: {
      feedbackWithin60: ordinary.feedback.n
        ? groups.ordinary.filter(
            (row) => row.feedback !== null && row.feedback <= 60,
          ).length
        : null,
      medianWithin180: median === null ? null : median <= 180,
      p95Within300: p95 === null ? null : p95 <= 300,
    },
  }
}

if (import.meta.main)
  console.log(JSON.stringify(baseline(process.argv[2] ?? ''), null, 2))
