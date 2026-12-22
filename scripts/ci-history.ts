import { hash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  aggregate,
  type baseline,
  cohorts,
  feedbackTiming,
  hostedBaseline,
  pool,
  readReports,
  repositoryBaseline,
  utcDate,
} from './ci-baseline.ts'

type Group = (typeof cohorts)[number] & {
  data: ReturnType<typeof aggregate>
}
type Daily = {
  groups: Group[]
  coverage: Record<string, number>
  integrations: Record<string, string>
}
const timings = [
  'queue',
  'feedbackQueue',
  'feedback',
  'firstFailure',
  'verdict',
] as const
const outcomes = [
  'delivered',
  'failure',
  'timeout',
  'superseded',
  'cancelled',
] as const
const work = ['runner', 'retrySeconds', 'cancelledSeconds'] as const

function load(dir: string, day: string): Daily | null {
  let text: string
  try {
    text = readFileSync(join(dir, `${day}.json`), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const saved = JSON.parse(text)
  if (
    saved.day !== day ||
    saved.digest !== hash('sha256', JSON.stringify(saved.daily))
  )
    throw new Error(`Invalid history for ${day}`)
  return saved.daily
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

function reconcile(
  report: ReturnType<typeof baseline>,
  previous: Daily | null,
): Daily {
  const coverage: Record<string, number> = {}
  const integrations: Record<string, string> = {}
  const groups: Group[] = []
  for (const { workload, runnerClass } of cohorts) {
    const rows = report[workload].attempts.filter(
      (r) => r.runnerClass === runnerClass,
    )
    if (!rows.length) continue
    const data = aggregate(
      rows.map((row) => {
        // Why: one run gaining a measurement cannot offset another losing it.
        const key = (field: string) =>
          hash('sha256', `${row.run}:${row.head}:${field}`)
        coverage[key('retries')] = row.retries
        for (const field of outcomes) if (row[field]) coverage[key(field)] = 1
        for (const field of timings)
          if (row[field] !== null) coverage[key(field)] = 1
        for (const field of work)
          if (row[field] !== null) coverage[key(field)] = row[field]
        // Why: a new retry can outweigh a missing job in the same run.
        for (const job of row.jobWork)
          if (job.seconds !== null)
            coverage[key(`job:${job.attempt}:${job.id}`)] = job.seconds

        // Why: a retry can arrive after its first-attempt checkout report expires.
        const pin = key('integration')
        const old = previous?.integrations[pin]
        const integration =
          row.integration === null
            ? (old ?? null)
            : hash('sha256', row.integration)
        if (old && old !== integration)
          throw new Error(`Stale integration for ${report.day}`)
        if (integration) integrations[pin] = integration
        return { ...row, integration }
      }),
    )
    // Why: independently ordered samples preserve ranks without linking measures by run.
    for (const field of [...timings, 'runner'] as const)
      data[field].sort((a, b) => (a ?? -1) - (b ?? -1))
    data.integrations.sort()
    groups.push({ workload, runnerClass, data })
  }
  for (const [key, old] of Object.entries(previous?.coverage ?? {}))
    if ((coverage[key] ?? -1) < old)
      throw new Error(`Stale or incomplete refresh for ${report.day}`)
  // Why: insertion order would associate otherwise independent fingerprints.
  return {
    groups,
    coverage: Object.fromEntries(Object.entries(coverage).sort()),
    integrations: Object.fromEntries(Object.entries(integrations).sort()),
  }
}

function requireCompleteDay(day: string) {
  utcDate(day)
  if (day >= today()) throw new Error('Refresh only complete UTC days')
}

export function snapshot(
  dir: string,
  { checks, work }: ReturnType<typeof repositoryBaseline>,
) {
  const { day } = checks
  requireCompleteDay(day)
  const daily = reconcile(checks, load(dir, day))
  return {
    day,
    feedbackTiming,
    work,
    groups: daily.groups.map(({ workload, runnerClass, data }) => ({
      workload,
      runnerClass,
      ...pool([data]),
    })),
  }
}

export function refresh(dir: string, report: ReturnType<typeof baseline>) {
  const { day } = report
  requireCompleteDay(day)
  const file = join(dir, `${day}.json`)
  const lock = `${file}.lock`
  mkdirSync(lock)
  try {
    const daily = reconcile(report, load(dir, day))
    const digest = hash('sha256', JSON.stringify(daily))
    const temp = join(dir, `${day}.${randomUUID()}.tmp`)
    writeFileSync(temp, JSON.stringify({ day, daily, digest }), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    renameSync(temp, file)
  } finally {
    rmdirSync(lock)
  }
}

type Window = ReturnType<typeof pool> | null

export function advisory(
  workload: Group['workload'],
  week: Window,
  month: Window,
) {
  function latency(window: Window, rank: 'median' | 'p95') {
    if (
      !window ||
      window.verdict.n !== window.availability.delivered ||
      window.verdict.n < (rank === 'median' ? 20 : 100)
    )
      return null
    return window.verdict[rank]
  }
  function budget(value: number | null, limit: number) {
    if (workload !== 'ordinary') return 'not-applicable'
    if (value === null) return 'insufficient-data'
    return value > limit ? 'optimize' : 'below-trigger'
  }
  const median = latency(week, 'median')
  const prior = latency(month, 'median')
  function medianIncrease() {
    if (median === null || prior === null || prior <= 0)
      return 'insufficient-data'
    // Why: an even sample can give half milliseconds. Compare integers at equality.
    const before = Math.round(prior * 2000)
    const after = Math.round(median * 2000)
    return after * 5 >= before * 6 && after - before >= 30000
      ? 'optimize'
      : 'below-trigger'
  }
  function workIncrease() {
    const before = month?.runner
    const after = week?.runner
    if (
      !before?.total ||
      after?.total == null ||
      !before.verifiedIntegrations ||
      before.verifiedIntegrations < 20 ||
      !after.verifiedIntegrations ||
      after.verifiedIntegrations < 20
    )
      return 'insufficient-data'
    // Why: comparing rounded rates can lose an exact 20% increase.
    return Math.round(after.total * 1000) * before.verifiedIntegrations * 5 >=
      Math.round(before.total * 1000) * after.verifiedIntegrations * 6
      ? 'investigate'
      : 'below-trigger'
  }
  return {
    medianBudget: budget(median, 180),
    p95Budget: budget(latency(week, 'p95'), 300),
    medianIncrease: medianIncrease(),
    workIncrease: workIncrease(),
  }
}

export function compare(dir: string, asOf = today()) {
  const end = utcDate(asOf)
  if (asOf > today()) throw new Error('Cannot compare future days')
  const date = (ago: number) =>
    new Date(end - ago * 86400000).toISOString().slice(0, 10)
  function window(first: number, last: number) {
    const missingDates: string[] = []
    const groups: Group[] = []
    for (let ago = first; ago >= last; ago--) {
      const day = date(ago)
      const saved = load(dir, day)
      if (saved) groups.push(...saved.groups)
      else missingDates.push(day)
    }
    return {
      groups,
      dates: { from: date(first), through: date(last), missingDates },
    }
  }
  const recent = window(7, 1)
  const preceding = window(37, 8)
  const groups = []
  for (const { workload, runnerClass } of cohorts) {
    const select = (items: Group[]) =>
      items
        .filter((g) => g.workload === workload && g.runnerClass === runnerClass)
        .map((g) => g.data)
    const current = select(recent.groups)
    const prior = select(preceding.groups)
    if (!current.length && !prior.length) continue
    const week = pool(current)
    const month = pool(prior)
    const known = runnerClass !== 'unknown'
    groups.push({
      workload,
      runnerClass,
      comparable: known && current.length > 0 && prior.length > 0,
      recent: week,
      preceding: month,
      advisory: advisory(
        workload,
        known && !recent.dates.missingDates.length ? week : null,
        known && !preceding.dates.missingDates.length ? month : null,
      ),
    })
  }
  return {
    asOf,
    feedbackTiming,
    recent: recent.dates,
    preceding: preceding.dates,
    groups,
  }
}

if (import.meta.main) {
  const [command, dir, date, ...reports] = process.argv.slice(2)
  if (command === 'refresh' && dir && date) {
    // Why: collecting a partial day can take until after midnight.
    requireCompleteDay(date)
    refresh(dir, hostedBaseline(date, reports))
  } else if (command === 'snapshot' && dir && date) {
    requireCompleteDay(date)
    const sample = repositoryBaseline(
      date,
      undefined,
      undefined,
      readReports(reports),
    )
    console.log(JSON.stringify(snapshot(dir, sample), null, 2))
  } else if (command === 'compare' && dir && !reports.length) {
    console.log(JSON.stringify(compare(dir, date), null, 2))
  } else {
    throw new Error(
      'Expected refresh|snapshot DIR DATE [check.json ...] or compare DIR [AS_OF]',
    )
  }
}
