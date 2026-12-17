import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import {
  object,
  requiredReviews,
  revision,
  specialistSources,
} from './review.ts'

type Row = Record<string, unknown>

function id(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
  )
}

function rows(
  name: string,
  items: unknown,
  inspect: (row: Row, id: string) => string | undefined,
) {
  if (!Array.isArray(items) || (!items.length && name !== 'findings'))
    return `missing ${name}`
  const seen = new Set<string>()
  for (const item of items) {
    if (!object(item) || !id(item.id)) return `invalid ${name} id`
    if (seen.has(item.id)) return `duplicate ${name} id`
    seen.add(item.id)
    const error = inspect(item, item.id)
    if (error) return error
  }
}

function rule(row: Row) {
  if (
    Object.keys(row).length !== 2 ||
    typeof row.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.sha256)
  )
    return 'invalid rules digest'
}

function check(row: Row) {
  if (row.status === 'pass' && Object.keys(row).length === 2) return
  if (
    row.status === 'skip' &&
    row.reason === 'not_selected' &&
    Object.keys(row).length === 3
  )
    return
  return 'invalid checks result or skip reason'
}

function reviewer(row: Row): string | undefined {
  if (Object.keys(row).length !== 3 || !id(row.model))
    return 'invalid reviewers model or fields'
  return rows(
    'findings',
    row.findings,
    ({ id, severity, answer, ...extra }) => {
      if (
        Object.keys(extra).length ||
        (severity !== 'medium' && severity !== 'low') ||
        (answer !== 'fixed' &&
          answer !== 'follow_up' &&
          answer !== 'not_applicable')
      )
        return 'invalid or blocking findings'
    },
  )
}

function reviewProblem(
  reviewers: unknown,
  families: string[],
  checks: unknown,
) {
  const ids = new Set<string>()
  const roles = new Set(requiredReviews([], false))
  const known = requiredReviews(specialistSources, true)
  const error = rows('reviewers', reviewers, (row, source) => {
    ids.add(source)
    if (families.length) {
      const [family, role, ...extra] = source.split(':')
      if (
        !family ||
        !families.includes(family) ||
        !role ||
        extra.length ||
        !known.includes(role)
      )
        return 'invalid reviewers session'
      roles.add(role)
    }
    return reviewer(row)
  })
  if (error) return error
  if (!families.length) {
    for (const role of roles)
      if (!ids.has(role)) return 'missing mandatory reviewers'
  }
  for (const family of families)
    for (const role of roles)
      if (!ids.has(`${family}:${role}`)) return 'missing family reviewers'
  return rows('checks', checks, (row, source) => {
    if (
      families.length &&
      row.status === 'skip' &&
      (roles.has(source) || ids.has(source))
    )
      return 'selected reviewer cannot be skipped'
    return check(row)
  })
}

export function recordProblem(record: Row) {
  const { version, result, ...evidence } = record
  if (version !== 1 && version !== 2) return 'unsupported version'
  if (result !== 'pass') return 'invalid result'
  const {
    repository,
    target,
    base,
    head,
    tree,
    approval,
    requirements,
    decision,
    rules,
    checks,
    reviewers,
    families,
    entry,
    round,
    pr,
    ...extra
  } = evidence
  if (Object.keys(extra).length || (version === 1 && families !== undefined))
    return 'unexpected fields'
  if (
    version === 2 &&
    (!Array.isArray(families) ||
      !families.length ||
      new Set(families).size !== families.length ||
      !families.every((family) => family === 'claude' || family === 'astra'))
  )
    return 'invalid families'
  if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    return 'invalid repository'
  if (typeof target !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(target))
    return 'invalid target'
  for (const [field, value] of Object.entries({ pr, entry, round })) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      return `invalid ${field}`
  }
  for (const [field, value] of Object.entries({ base, head, tree })) {
    if (!revision(value)) return `invalid ${field}`
  }
  if (!id(approval)) return 'invalid approval'
  if (
    !Array.isArray(requirements) ||
    !requirements.length ||
    !requirements.every(id)
  )
    return 'invalid requirements'
  if (new Set(requirements).size !== requirements.length)
    return 'duplicate requirements'
  if (
    !object(decision) ||
    Object.keys(decision).length !== 6 ||
    !id(decision.id) ||
    !id(decision.actor) ||
    decision.head !== head ||
    decision.round !== round ||
    decision.entry !== entry ||
    (decision.plan !== 'confirmed_without_plan' &&
      decision.plan !== 'confirmed_with_plan')
  )
    return 'invalid or stale decision'
  return (
    rows('rules', rules, rule) ??
    reviewProblem(reviewers, Array.isArray(families) ? families : [], checks)
  )
}

function problem(input: unknown) {
  if (!object(input) || !object(input.expected) || !object(input.record))
    return 'missing input'
  if (Object.keys(input).length !== 2) return 'unexpected fields'
  const error = recordProblem(input.record)
  if (error) return error
  const { version, result, ...evidence } = input.record
  for (const [field, value] of Object.entries(evidence)) {
    if (!isDeepStrictEqual(input.expected[field], value))
      return `mismatched ${field}`
  }
  if (Object.keys(input.expected).length !== Object.keys(evidence).length)
    return 'unexpected expectations'
}

function diagnose(raw: string) {
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    return 'invalid JSON'
  }
  const error = problem(input)
  if (error) return error
  // Why: JSON.parse discards duplicate keys. No valid field contains whitespace.
  if (JSON.stringify(input) !== raw.replace(/\s/g, ''))
    return 'duplicate keys or noncanonical JSON'
}

export function readAttestation(raw: string) {
  const reason = diagnose(raw)
  return {
    structure: reason ? 'invalid' : 'valid',
    origin: 'unverified',
    reason,
  } as const
}

if (import.meta.main) {
  const result = readAttestation(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(result))
  if (result.reason) process.exitCode = 1
}
