import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'
import type { Journal } from './investigations.ts'
import { scheduled } from './scheduled.ts'

type Report = {
  event: string
  revision: string
  attempt: number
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

type Snapshot = {
  revision: string
  workflow: number
  schedule: unknown
  complete: boolean
  verification: 'sound' | 'compromised' | 'unknown'
  humanHold: boolean
  incidents: Incident[]
  candidate?: Report
}

const passes = Object.fromEntries(
  [...scenarios].map(([name, [, ...cases]]) => [
    name,
    'P'.repeat(cases.length),
  ]),
)

function passed(report: Report | undefined, event: string, revision: string) {
  return (
    report?.event === event &&
    report.revision === revision &&
    report.attempt === 1 &&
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
    !journal.evidence.every(
      (entry) =>
        typeof entry === 'string' &&
        /^Run [1-9]\d* attempt [1-9]\d* at [a-f0-9]{40}$/.test(entry),
    ) ||
    decision.number !== journal.number ||
    decision.scenario !== scenario ||
    !isDeepStrictEqual(decision.evidence, journal.evidence)
  )
    return 'held'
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
    if (!pass || pass.head_sha !== recovery.revision) return 'held'
    const started = Date.parse(pass.run_started_at)
    if (
      !journal.evidence.every(
        (entry) => started > (history.failures.get(entry) ?? Infinity),
      )
    )
      return 'held'
  }
  for (const entry of journal.evidence) {
    const failed = entry.slice(-40)
    if (
      entry.startsWith(`Run ${recovery.id} `) ||
      failed === recovery.revision ||
      !ancestor(failed, recovery.revision)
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
      ? disposition(incident, commit, history, pr?.base)
      : 'unrelated'
    console.log(`${issue}: ${scenario} ${result}`)
    if (result === 'held') held = true
  }
  if (held) throw new Error('Unresolved scheduled failure')
}
