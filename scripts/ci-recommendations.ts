import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'
import {
  type baseline,
  runnerClasses,
  timeoutFlags,
  utcDate,
  workloads,
} from './ci-baseline.ts'
import { advisory, type compare } from './ci-history.ts'
import type { progress } from './ci-progress.ts'

type Baseline = ReturnType<typeof baseline>
type Attempt = Baseline['ordinary']['attempts'][number]
type Progress = ReturnType<typeof progress> & {
  run: number
  job: number
  attempt: number
}
type Issues = {
  repository: string
  totalCount: number
  nodes: { number: number; title: string; assignees: { id: number }[] }[]
}
type Timing = {
  run: number
  attempt: number
  fault: number
  integration: string
  passed: boolean
  startedAt: string
  seconds: number
}
type Scheduled = {
  run: number
  attempt: number
  head: string
  runnerClass: Attempt['runnerClass']
  startedAt: string
  seconds: number
  scenario: string
  position: number
  passed: boolean
}
type History = ReturnType<typeof compare>
type Snapshot = {
  baselines: Baseline[]
  progress?: Progress[]
  issues?: Issues
  timing?: Timing[]
  scheduled?: Scheduled[]
  history?: History[]
}

type Evidence = {
  run?: number
  url: string
  head?: string
  integration?: string | null
  at: string | null
  from?: string
  n?: number
  seconds?: number
  state?: string
  lastPhase?: string | null
  last?: string | null
  count24h?: number | null
}
type Observation = {
  workload: string
  runnerClass: string
  phase: string
  cause: string
  title?: string
  lastTimeoutAt?: string | null
  action: 'flag' | 'investigate' | 'optimize' | 'pass'
  evidence: Evidence
}

const repo = 'https://github.com/to11ai/nigel'
function id(value: number) {
  return Number.isSafeInteger(value) && value > 0
}
function stamp(value: string | null): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  )
}
function sha(value: string | null) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

function unique<T>(items: Map<number, T>, key: number, value: T) {
  if (!id(key)) throw new Error('Invalid identity')
  if (!items.has(key)) {
    items.set(key, value)
    return true
  }
  if (!isDeepStrictEqual(items.get(key), value))
    throw new Error('Conflicting evidence')
  return false
}

const phases = [
  'provisioning',
  'installation',
  'root',
  'database',
  'tests',
  'cleanup',
  'runnerCleanup',
] as const
function symptoms(row: Attempt, observations: Map<number, Progress>) {
  const activity = row.timeoutJobs.flatMap((job) => {
    const report = observations.get(job)
    if (report?.run !== row.run) return []
    return phases.flatMap((phase) => {
      const sample = report.phases[phase]
      if (
        typeof sample?.closed !== 'boolean' ||
        !stamp(sample.last) ||
        ![
          'observed',
          'slow_progress',
          'suspected_stall',
          'insufficient_evidence',
        ].includes(sample.state)
      )
        return []
      return [
        {
          phase,
          lastPhase: phase,
          state: sample.state,
          last: sample.last,
          closed: sample.closed,
        },
      ]
    })
  })
  activity.sort(
    (a, b) => b.last.localeCompare(a.last) || a.phase.localeCompare(b.phase),
  )
  const active = new Map<string, (typeof activity)[number]>()
  for (const sample of activity) {
    const key = `${sample.phase}/${sample.state}`
    if (!sample.closed && !active.has(key)) active.set(key, sample)
  }
  if (active.size) return [...active.values()]
  const latest = activity[0]
  return [
    {
      phase: 'unknown',
      state: 'insufficient_evidence',
      lastPhase: latest?.phase ?? null,
      last: latest?.last ?? null,
    },
  ]
}

function existing(issues?: Issues) {
  const nodes =
    issues?.repository === 'to11ai/nigel' && Array.isArray(issues.nodes)
      ? issues.nodes
      : []
  let complete =
    issues?.repository === 'to11ai/nigel' &&
    Array.isArray(issues.nodes) &&
    issues.totalCount === nodes.length
  const seen = new Set<number>()
  const valid = nodes.filter((issue) => {
    if (
      !id(issue?.number) ||
      seen.has(issue.number) ||
      typeof issue.title !== 'string' ||
      !Array.isArray(issue.assignees) ||
      !issue.assignees.every((owner) => id(owner?.id))
    ) {
      complete = false
      return false
    }
    seen.add(issue.number)
    return true
  })
  return (title: string, timing: boolean) => {
    const matches = valid
      .filter(
        (issue) => issue.title === title || (timing && issue.number === 1056),
      )
      .map((issue) => ({
        number: issue.number,
        owners: issue.assignees.map((owner) => owner.id).sort((a, b) => a - b),
      }))
      .sort((a, b) => a.number - b.number)
    return {
      lookup: complete ? 'complete' : 'incomplete',
      matches,
      unowned: !matches.length || matches.some((m) => !m.owners.length),
    }
  }
}

function measured(
  start: string | null,
  seconds: number | null,
  passed: boolean,
) {
  if (
    !stamp(start) ||
    seconds === null ||
    !Number.isFinite(seconds) ||
    seconds < 0
  )
    throw new Error('Invalid measurement')
  return {
    at: passed
      ? start
      : new Date(Date.parse(start) + seconds * 1000).toISOString(),
    seconds,
  }
}

function scheduledCases(records: Scheduled[]): Observation[] {
  return records
    .filter((r) => r.attempt === 1)
    .map(
      ({
        run,
        head,
        scenario,
        position,
        passed,
        runnerClass,
        startedAt,
        seconds,
      }) => {
        const cases = scenarios.get(scenario)
        if (
          !id(run) ||
          !sha(head) ||
          !runnerClasses.includes(runnerClass) ||
          !cases ||
          !id(position) ||
          position >= cases.length ||
          typeof passed !== 'boolean'
        )
          throw new Error('Invalid scheduled case')
        return {
          workload: 'scheduled',
          runnerClass,
          phase: 'tests',
          cause: `${scenario}:${position}`,
          title: `Scheduled acceptance: ${scenario} case ${position}`,
          action: passed ? 'pass' : 'investigate',
          evidence: {
            run,
            url: `${repo}/actions/runs/${run}/attempts/1`,
            head,
            integration: head,
            ...measured(startedAt, seconds, passed),
          },
        }
      },
    )
}

function attempts({ baselines, progress = [], timing = [] }: Snapshot) {
  const observations = new Map<number, Progress>()
  for (const item of progress)
    if (item.attempt === 1) unique(observations, item.job, item)
  const runs = new Map<number, { workload: string; row: Attempt }>()
  const reports = baselines.map((report) => structuredClone(report))
  for (const report of reports)
    for (const workload of workloads) {
      report[workload].attempts = report[workload].attempts.filter((row) => {
        if (
          !runnerClasses.includes(row.runnerClass) ||
          !sha(row.head) ||
          (row.integration !== null && !sha(row.integration)) ||
          (row.timeoutAt !== null && !stamp(row.timeoutAt))
        )
          throw new Error('Invalid baseline')
        return unique(runs, row.run, { workload, row })
      })
    }
  const entries: Observation[] = timeoutFlags(reports).flatMap(
    ({ workload, runnerClass, run, at, count24h, investigate }) => {
      const row = runs.get(run)?.row
      if (!row) throw new Error('Missing run')
      return symptoms(row, observations).map(
        ({ phase, state, lastPhase, last }) => ({
          workload,
          runnerClass,
          phase,
          cause: `timeout:${state}`,
          lastTimeoutAt:
            row.timeoutJobs.length === 1 ? at : (row.lastTimeoutAt ?? null),
          action: investigate ? 'investigate' : 'flag',
          evidence: {
            run,
            url: `${repo}/actions/runs/${run}/attempts/1`,
            head: row.head,
            integration: row.integration,
            at,
            count24h,
            state,
            lastPhase,
            last,
          },
        }),
      )
    },
  )
  // Why: another job can fail or time out after this case finishes.
  for (const {
    run,
    attempt,
    fault,
    integration,
    passed,
    startedAt,
    seconds,
  } of timing) {
    if (attempt !== 1) continue
    const match = runs.get(run)
    if (
      !match ||
      !id(fault) ||
      !sha(integration) ||
      match.row.integration !== integration ||
      typeof passed !== 'boolean' ||
      !stamp(match.row.executionStartedAt) ||
      startedAt < match.row.executionStartedAt
    )
      throw new Error('Invalid timing observation')
    entries.push({
      workload: match.workload,
      runnerClass: match.row.runnerClass,
      phase: 'tests',
      cause: `timing:${fault}`,
      action: passed ? 'pass' : 'investigate',
      evidence: {
        run,
        url: `${repo}/actions/runs/${run}/attempts/1`,
        head: match.row.head,
        integration,
        ...measured(startedAt, seconds, passed),
      },
    })
  }
  for (const { workload, row } of runs.values()) {
    const { run, runnerClass, startedAt, head, integration, verdict, failure } =
      row
    if (
      row.delivered !== true ||
      failure !== false ||
      row.cancelled !== false ||
      row.timeout !== false ||
      !integration ||
      !startedAt ||
      verdict === null
    )
      continue
    entries.push({
      workload,
      runnerClass,
      phase: 'all',
      cause: 'timeout',
      action: 'pass',
      evidence: {
        run,
        url: `${repo}/actions/runs/${run}/attempts/1`,
        head,
        integration,
        ...measured(startedAt, verdict, true),
      },
    })
  }
  return entries
}

function trends(history: History[]) {
  const rows: Observation[] = []
  for (const report of history) {
    if (typeof report.asOf !== 'string') throw new Error('Invalid date')
    const end = utcDate(report.asOf)
    const date = (ago: number) =>
      new Date(end - ago * 86400000).toISOString().slice(0, 10)
    const from = date(7)
    if (
      report.recent.from !== from ||
      report.recent.through !== date(1) ||
      report.preceding.from !== date(37) ||
      report.preceding.through !== date(8)
    )
      throw new Error('Invalid history windows')
    if (report.recent.missingDates.length) continue
    for (const { workload, runnerClass, recent, preceding } of report.groups) {
      if (
        !workloads.includes(workload) ||
        !runnerClasses.includes(runnerClass) ||
        runnerClass === 'unknown'
      )
        continue
      const triggers = advisory(
        workload,
        recent,
        report.preceding.missingDates.length ? null : preceding,
      )
      for (const cause of [
        'medianBudget',
        'medianIncrease',
        'p95Budget',
        'workIncrease',
      ] as const) {
        const decision = triggers[cause]
        if (
          decision !== 'below-trigger' &&
          decision !== 'optimize' &&
          decision !== 'investigate'
        )
          continue
        const work = cause === 'workIncrease'
        const n = work ? recent.runner.verifiedIntegrations : recent.verdict.n
        const seconds = work
          ? recent.runner.perVerifiedIntegration
          : cause === 'p95Budget'
            ? recent.verdict.p95
            : recent.verdict.median
        if (
          !n ||
          !id(n) ||
          seconds === null ||
          !Number.isFinite(seconds) ||
          seconds < 0
        )
          throw new Error('Invalid history')
        rows.push({
          workload,
          runnerClass,
          phase: work ? 'runner' : 'verdict',
          cause,
          action: decision === 'below-trigger' ? 'pass' : decision,
          evidence: {
            at: report.asOf,
            from,
            seconds,
            n,
            url: `${repo}/actions/workflows/check.yml?query=created%3A${from}..${report.recent.through}`,
          },
        })
      }
    }
  }
  return rows
}

export function recommendations(snapshot: Snapshot) {
  const lookup = existing(snapshot.issues)
  const entries = [
    ...attempts(snapshot),
    ...scheduledCases(snapshot.scheduled ?? []),
    ...trends(snapshot.history ?? []),
  ]
  const groups = Map.groupBy(
    entries,
    ({ workload, runnerClass, phase, cause }) =>
      `${workload}/${runnerClass}/${phase}/${cause}`,
  )
  const results = []
  for (const [key, rows] of groups) {
    const runs = new Map<number, Observation>()
    for (const row of rows)
      unique(runs, row.evidence.run ?? utcDate(row.evidence.at ?? ''), row)
    const failures = [...runs.values()]
      .filter((row) => row.action !== 'pass')
      .sort((a, b) => order(a.evidence, b.evidence))
    const first = failures[0]
    const latest = failures.at(-1)
    if (!first || !latest) continue
    const { workload, runnerClass, phase, cause } = first
    // Why: the first run to time out can have the last job to finish.
    let after = latest.evidence.at
    for (const { lastTimeoutAt, evidence } of failures) {
      if (lastTimeoutAt === undefined) continue
      if (
        !stamp(lastTimeoutAt) ||
        !evidence.at ||
        lastTimeoutAt < evidence.at
      ) {
        after = null
        break
      }
      if (after && lastTimeoutAt > after) after = lastTimeoutAt
    }
    const passes = cause.startsWith('timeout:')
      ? (groups.get(`${workload}/${runnerClass}/all/timeout`) ?? [])
      : [...runs.values()]
    const recovery = passes
      .filter(
        ({ action, evidence }) =>
          action === 'pass' &&
          runnerClass !== 'unknown' &&
          first.evidence.at &&
          after &&
          evidence.at &&
          (evidence.from
            ? evidence.from >= after &&
              evidence.seconds !== undefined &&
              latest.evidence.seconds !== undefined &&
              evidence.seconds < latest.evidence.seconds
            : evidence.at > after),
      )
      .map((r) => r.evidence)
      .sort(order)
    const related =
      workload === 'scheduled'
        ? 1021
        : cause.startsWith('timing:')
          ? 1056
          : null
    results.push({
      key,
      workload,
      runnerClass,
      phase,
      cause,
      ...lookup(first.title ?? `CI: ${key}`, related === 1056),
      related: related ? `${repo}/issues/${related}` : null,
      action: rows.some((r) => r.action === 'investigate')
        ? 'investigate'
        : first.action,
      occurrences: failures.length,
      first: first.evidence,
      latest: latest.evidence,
      recovery,
    })
  }
  return results.sort((a, b) => a.key.localeCompare(b.key))
}

function order(a: Evidence, b: Evidence) {
  return (a.at ?? '').localeCompare(b.at ?? '') || (a.run ?? 0) - (b.run ?? 0)
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        recommendations(JSON.parse(readFileSync(0, 'utf8'))),
        null,
        2,
      ),
    )
  } catch {
    console.error('Invalid or conflicting CI evidence')
    process.exitCode = 1
  }
}
