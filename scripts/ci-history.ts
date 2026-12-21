import { hash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  aggregate,
  type baseline,
  feedbackTiming,
  hostedBaseline,
  pool,
  runnerClasses,
  utcDate,
} from './ci-baseline.ts'

const workloads = ['ordinary', 'extended', 'main', 'stress'] as const
const cohorts = workloads.flatMap((workload) =>
  runnerClasses.map((runnerClass) => ({ workload, runnerClass })),
)
type Group = (typeof cohorts)[number] & {
  data: ReturnType<typeof aggregate>
}

function load(dir: string, day: string): Group[] | null {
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
    saved.digest !== hash('sha256', JSON.stringify(saved.groups))
  )
    throw new Error(`Invalid history for ${day}`)
  return saved.groups
}

function coverage(groups: Group[]) {
  // Why: late jobs can move a run between groups, so compare the whole date.
  const counts = new Map<string, number>()
  for (const { data } of groups) {
    for (const key of [
      'runs',
      'retries',
      'delivered',
      'failures',
      'timeouts',
      'superseded',
    ] as const)
      counts.set(key, (counts.get(key) ?? 0) + data[key])
    for (const id of data.integrations)
      if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

export function refresh(dir: string, report: ReturnType<typeof baseline>) {
  const { day } = report
  utcDate(day)
  if (day >= today()) throw new Error('Refresh only complete UTC days')
  const groups: Group[] = []
  for (const { workload, runnerClass } of cohorts) {
    const rows = report[workload].attempts.filter(
      (r) => r.runnerClass === runnerClass,
    )
    if (!rows.length) continue
    const data = aggregate(rows)
    // Why: independently ordered samples preserve ranks without linking measures by run.
    for (const samples of [
      data.queue,
      data.feedbackQueue,
      data.feedback,
      data.firstFailure,
      data.verdict,
      data.runner,
    ])
      samples.sort((a, b) => (a ?? -1) - (b ?? -1))
    data.integrations = data.integrations
      .map((id) => (id === null ? null : hash('sha256', id)))
      .sort()
    groups.push({ workload, runnerClass, data })
  }
  const old = coverage(load(dir, day) ?? [])
  const next = coverage(groups)
  for (const [key, count] of old)
    if ((next.get(key) ?? 0) < count)
      throw new Error(`Stale or incomplete refresh for ${day}`)
  const digest = hash('sha256', JSON.stringify(groups))
  const temp = join(dir, `${day}.${randomUUID()}.tmp`)
  writeFileSync(temp, JSON.stringify({ day, groups, digest }), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  renameSync(temp, join(dir, `${day}.json`))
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
      if (saved) groups.push(...saved)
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
    if (current.length || prior.length)
      groups.push({
        workload,
        runnerClass,
        comparable:
          runnerClass !== 'unknown' && current.length > 0 && prior.length > 0,
        recent: pool(current),
        preceding: pool(prior),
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
    refresh(dir, hostedBaseline(date, reports))
  } else if (command === 'compare' && dir && !reports.length) {
    console.log(JSON.stringify(compare(dir, date), null, 2))
  } else {
    throw new Error(
      'Expected refresh DIR DATE [check.json ...] or compare DIR [AS_OF]',
    )
  }
}
