import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'
import { type Journal, parseOccurrence } from './investigations.ts'
import { scheduled } from './scheduled.ts'

type Report = {
  event: string
  revision: string
  attempt: number
  executionMs: number
  scheduleDelayMs: number | null
  passed: boolean
  scenarios: Record<string, string>
}

type Incident = {
  scenario: string
  journal: Journal | null
  decision?: {
    number: number
    scenario: string
    evidence: string[]
    merge?: string
    recovery?: { id: number; revision: string; report: Report }
  }
}

export type Snapshot = {
  revision: string
  workflow: number
  schedule: unknown
  complete: boolean
  verification: 'sound' | 'compromised' | 'unknown'
  humanHold: boolean
  incidents: Incident[]
  candidateRun?: number
  candidate?: Report
}

const passes = Object.fromEntries(
  [...scenarios].map(([name, [, ...cases]]) => [
    name,
    'P'.repeat(cases.length),
  ]),
)

export function passed(
  report: Report | undefined,
  event: string,
  revision: string,
) {
  return (
    report?.event === event &&
    report.revision === revision &&
    report.attempt === 1 &&
    Number.isSafeInteger(report.executionMs) &&
    report.executionMs >= 0 &&
    (report.scheduleDelayMs === null ||
      (event === 'schedule' &&
        Number.isSafeInteger(report.scheduleDelayMs) &&
        report.scheduleDelayMs >= 0)) &&
    report.passed === true &&
    isDeepStrictEqual(report.scenarios, passes)
  )
}

function ancestor(before: string, after: string) {
  return (
    spawnSync(
      'git',
      ['--no-replace-objects', 'merge-base', '--is-ancestor', before, after],
      {
        stdio: 'ignore',
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      },
    ).status === 0
  )
}

function disposition(
  { scenario, journal, decision }: Incident,
  commit: string,
  history: ReturnType<typeof scheduled> | undefined,
  base?: string,
) {
  // Why: another occurrence under the same issue invalidates the decision.
  if (
    !decision ||
    !journal?.number ||
    !Number.isSafeInteger(journal.number) ||
    journal.number < 1 ||
    journal.pending !== null ||
    !Array.isArray(journal.evidence) ||
    !journal.evidence.length ||
    decision.number !== journal.number ||
    decision.scenario !== scenario ||
    !isDeepStrictEqual(decision.evidence, journal.evidence)
  )
    return 'held'
  const occurrences = journal.evidence
    .map(parseOccurrence)
    .filter((item) => item !== undefined)
  if (occurrences.length !== journal.evidence.length) return 'held'
  if ('merge' in decision)
    return base && decision.merge === commit && !('recovery' in decision)
      ? 'corrective'
      : 'held'

  const { recovery } = decision
  if (
    !recovery ||
    !Number.isSafeInteger(recovery.id) ||
    recovery.id < 1 ||
    typeof recovery.revision !== 'string' ||
    !/^[0-9a-f]{40}$/.test(recovery.revision) ||
    !passed(recovery.report, 'schedule', recovery.revision) ||
    !ancestor(recovery.revision, base ?? commit)
  )
    return 'held'
  if (history) {
    const pass = history.passes.get(recovery.id)
    if (!pass || pass.revision !== recovery.revision) return 'held'
    if (
      !journal.evidence.every(
        (entry) => pass.started > (history.failures.get(entry) ?? Infinity),
      )
    )
      return 'held'
  }
  for (const failed of occurrences) {
    if (
      failed.id === String(recovery.id) ||
      failed.revision === recovery.revision ||
      !ancestor(failed.revision, recovery.revision)
    )
      return 'held'
  }
  return 'recovered'
}

export function checkIncidents(
  input: string,
  commit: string,
  pr: { base: string; names: string[] } | null,
  assess: boolean,
) {
  let snapshot: Snapshot
  try {
    snapshot = JSON.parse(input)
    // Why: a second incidents field could replace the entire list.
    if (JSON.stringify(snapshot) !== input.trim()) throw new Error()
  } catch {
    throw new Error('Cannot read investigation snapshot')
  }
  if (
    snapshot?.revision !== commit ||
    snapshot.complete !== true ||
    !Array.isArray(snapshot.incidents) ||
    snapshot.verification !== 'sound' ||
    snapshot.humanHold !== false
  )
    throw new Error('Stale, incomplete or held investigation snapshot')
  if (!pr && !passed(snapshot.candidate, 'push', commit))
    throw new Error('Missing or stale candidate results')

  const history = assess
    ? scheduled(snapshot.workflow, snapshot.schedule)
    : undefined
  if (
    history &&
    !pr &&
    (!snapshot.candidateRun ||
      history.candidates.get(snapshot.candidateRun) !== commit)
  )
    throw new Error('Unverified candidate tag run')
  const { lines, held } = incidentReport(snapshot, history, pr)
  for (const line of lines) console.log(line)
  if (held) throw new Error('Unresolved scheduled failure')
}

export function incidentReport(
  snapshot: Snapshot,
  history: ReturnType<typeof scheduled> | undefined,
  pr: { base: string; names: string[] } | null,
) {
  if (snapshot.complete !== true || !Array.isArray(snapshot.incidents))
    throw new Error('Incomplete incident inventory')
  if (history) {
    const classified = new Set<string>()
    const issues = new Set<number>()
    for (const { journal } of snapshot.incidents) {
      if (!Array.isArray(journal?.evidence) || !journal.evidence.length)
        throw new Error('Missing scheduled occurrence')
      if (journal.number !== null) {
        if (issues.has(journal.number)) throw new Error('Split investigation')
        issues.add(journal.number)
      }
      for (const entry of journal.evidence) classified.add(entry)
    }
    if (!isDeepStrictEqual(new Set(history.failures.keys()), classified))
      throw new Error('Unclassified or stale scheduled failures')
  }

  const lines: string[] = []
  let held = false
  for (const incident of snapshot.incidents) {
    const { scenario, journal } = incident
    if (scenario !== 'suite' && !scenarios.has(scenario))
      throw new Error('Unknown incident scope')
    const number = journal?.number
    const issue =
      number && Number.isSafeInteger(number) && number > 0
        ? `#${number}`
        : 'Unconfirmed'
    const affected =
      !pr ||
      (scenario === 'suite' ? pr.names.length > 0 : pr.names.includes(scenario))
    const result = affected
      ? disposition(incident, snapshot.revision, history, pr?.base)
      : 'unrelated'
    lines.push(`${issue}: ${scenario} ${result}`)
    if (result === 'held') held = true
  }
  return { lines, held }
}
