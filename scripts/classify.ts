import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import type { CheckReport } from './check-report.ts'

type Reports = {
  initial: CheckReport | null
  base: CheckReport | null
  other?: CheckReport | null
  rerun?: CheckReport | null
}

function read(path: string): CheckReport | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function optional(paths: string[] | undefined) {
  if (!paths) return undefined
  return paths.length === 1 && paths[0] ? read(paths[0]) : null
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function observation(row: CheckReport) {
  if (row.rule !== row.failedTasks[0] || !/^(?:[×✖]|FAIL) /.test(row.observed))
    return row.observed
  if (
    !row.observed.startsWith('✖ ') &&
    (!('vitestLocations' in row) ||
      !Array.isArray(row.vitestLocations) ||
      !row.vitestLocations.every(text) ||
      !row.vitestLocations.includes(row.location ?? '') ||
      !text(row.vitestFile))
  )
    return null
  if (row.observed.startsWith('FAIL ')) return row.observed
  if (
    'untimedNodeTitle' in row &&
    row.untimedNodeTitle === true &&
    row.observed.startsWith('✖ ')
  )
    return row.observed
  const end = 'timedTitleLength' in row ? row.timedTitleLength : undefined
  if (
    typeof end !== 'number' ||
    !Number.isSafeInteger(end) ||
    end <= 0 ||
    !row.observed.startsWith(': ', end)
  )
    return null
  const title = row.observed
    .slice(0, end)
    .match(
      row.observed.startsWith('× ')
        ? /^(× .+) \d+ms$/
        : /^(✖ .+) \(\d+(?:\.\d+)?ms\)$/,
    )
  return title ? title[1] + row.observed.slice(end) : null
}

function complete(row: CheckReport) {
  return (
    row?.check === 'check' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.revision) &&
    text(row.reproducer) &&
    text(row.evidence) &&
    text(row.rule) &&
    text(row.observed) &&
    Array.isArray(row.tasks) &&
    row.tasks.length > 0 &&
    row.tasks.every(text) &&
    new Set(row.tasks).size === row.tasks.length &&
    Array.isArray(row.failedTasks) &&
    (row.status === 'passed'
      ? row.failedTasks.length === 0
      : row.status === 'failed' &&
        row.failedTasks.length === 1 &&
        row.tasks.includes(row.failedTasks[0] ?? '') &&
        text(row.location) &&
        row.comparable === true &&
        observation(row) !== null) &&
    text(row.conditions?.node) &&
    text(row.conditions.platform) &&
    text(row.conditions.arch) &&
    text(row.conditions.locale) &&
    text(row.conditions.timeZone)
  )
}

function locations(row: CheckReport) {
  return 'vitestLocations' in row && row.vitestLocations
    ? [row.vitestFile, row.vitestLocations]
    : row.location
}

function sameFailure(initial: CheckReport, row: CheckReport) {
  return (
    row.status === 'failed' &&
    row.failedTasks[0] === initial.failedTasks[0] &&
    row.rule === initial.rule &&
    isDeepStrictEqual(locations(row), locations(initial)) &&
    observation(row) === observation(initial)
  )
}

function related(
  initial: CheckReport,
  base: CheckReport,
  other?: CheckReport | null,
) {
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    }).trim()
  try {
    // A comparable rerun already names the initial commit.
    for (const row of other ? [initial, base, other] : [initial, base]) {
      if (
        git('rev-parse', '--verify', `${row.revision}^{commit}`) !==
        row.revision
      )
        return false
    }
    const [, ...parents] = git(
      'rev-list',
      '-1',
      '--parents',
      initial.revision,
    ).split(' ')
    if (other || parents.length > 1)
      return (
        other &&
        parents.length === 2 &&
        base.revision !== other.revision &&
        parents.includes(base.revision) &&
        parents.includes(other.revision)
      )
    git('merge-base', '--is-ancestor', base.revision, initial.revision)
    return true
  } catch {
    return false
  }
}

function classify({ initial, base, other, rerun }: Reports) {
  const runs = [initial, base, other, rerun].filter((row) => row != null)
  if (
    !initial ||
    !base ||
    other === null ||
    rerun === null ||
    !runs.every(complete) ||
    initial.status !== 'failed'
  )
    return 'inconclusive'
  if (
    runs.some(
      (row) =>
        initial.reproducer !== row.reproducer ||
        !isDeepStrictEqual(initial.tasks, row.tasks),
    )
  )
    return 'inconclusive'
  if (rerun && rerun.revision !== initial.revision) return 'inconclusive'
  if (initial.revision === base.revision) return 'inconclusive'
  if (
    runs.some((row) => !isDeepStrictEqual(initial.conditions, row.conditions))
  )
    return 'environment_difference'
  if (rerun && !sameFailure(initial, rerun)) return 'inconsistent_rerun'
  if (other)
    return base.status === 'passed' && other.status === 'passed'
      ? 'integration_conflict'
      : 'inconclusive'
  if (base.status === 'passed') return 'regression'
  return sameFailure(initial, base) ? 'pre_existing' : 'inconclusive'
}

// Compares the reported facts only. The command must verify ancestry in Git.
export function compareReports(reports: Reports) {
  const { initial, rerun } = reports
  const classification = classify(reports)
  const inconsistentRerun =
    classification === 'inconsistent_rerun' ||
    (classification === 'environment_difference' &&
      initial &&
      rerun &&
      isDeepStrictEqual(initial.conditions, rerun.conditions) &&
      !sameFailure(initial, rerun))
  return {
    classification,
    ...(inconsistentRerun && { inconsistentRerun: true }),
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      json: { type: 'boolean' },
      rerun: { type: 'string', multiple: true },
      other: { type: 'string', multiple: true },
    },
    allowPositionals: true,
  })
  const [first, against] = positionals
  if (!first || !against || positionals.length !== 2)
    throw Error(
      'Usage: node scripts/classify.ts initial.json base.json [--other parent.json] [--rerun retry.json] [--json]',
    )
  const initial = read(first)
  const base = read(against)
  const other = optional(values.other)
  const reports = { initial, base, other, rerun: optional(values.rerun) }
  let finding = compareReports(reports)
  if (
    initial &&
    base &&
    finding.classification !== 'inconclusive' &&
    !related(initial, base, other)
  )
    finding = { classification: 'inconclusive' }
  if (values.json) console.log(JSON.stringify({ ...finding, ...reports }))
  else {
    const { classification, inconsistentRerun } = finding
    console.log(classification)
    if (classification === 'environment_difference' && inconsistentRerun)
      console.log('inconsistent_rerun')
    for (const [role, row] of Object.entries(reports)) {
      if (row === null) console.log(`${role}: report unavailable`)
      if (!row) continue
      console.log(
        `${role} ${row.status}: ${row.rule} ${row.location ?? ''} ${row.observed}\nReproduce at ${row.revision}: ${row.reproducer}\nEvidence: ${row.evidence ?? 'unavailable'}`,
      )
      if (classification === 'environment_difference')
        console.log(JSON.stringify(row.conditions))
    }
  }
  process.exitCode = 1
}
