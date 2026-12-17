import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function text(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
  )
}

export function revision(value: unknown) {
  return text(value) && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value)
}

function covered(
  current: Record<string, unknown>,
  coverage: unknown,
  blockers: Set<string>,
) {
  const { requirements, deferrals = [] } = current
  if (
    !Array.isArray(requirements) ||
    !requirements.length ||
    !requirements.every(text) ||
    !Array.isArray(deferrals) ||
    !Array.isArray(coverage)
  )
    return false
  const missing = new Set(requirements)
  if (missing.size !== requirements.length) return false
  const approved = new Map<string, Record<string, unknown>>()
  for (const item of deferrals) {
    if (
      !object(item) ||
      !text(item.id) ||
      !missing.has(item.id) ||
      approved.has(item.id) ||
      !text(item.owner) ||
      !text(item.authority)
    )
      return false
    approved.set(item.id, item)
  }
  for (const item of coverage) {
    if (!object(item) || !text(item.id) || !missing.delete(item.id))
      return false
    switch (item.status) {
      case 'met':
        if (!text(item.evidence)) return false
        break
      case 'unmet':
        if (!text(item.finding) || !blockers.has(item.finding)) return false
        break
      case 'deferred': {
        const decision = approved.get(item.id)
        if (
          !decision ||
          item.authority !== decision.authority ||
          item.owner !== decision.owner
        )
          return false
        break
      }
      default:
        return false
    }
  }
  return missing.size === 0
}

export const specialistSources = [
  'adversarial_review',
  'ux_review',
  'comment_review',
  'ci_security_review',
  'integrity_review',
]

export function requiredReviews(specialists: string[], security: boolean) {
  const sources = ['standards_review', 'requirements_review', ...specialists]
  if (security) sources.push('security')
  return sources
}

export function selected(current: Record<string, unknown>) {
  const { entry, round, head, base, approval, securityRequired, specialists } =
    current
  if (
    ![entry, round].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    ) ||
    !revision(head) ||
    !revision(base) ||
    !text(approval) ||
    typeof securityRequired !== 'boolean' ||
    !Array.isArray(specialists) ||
    new Set(specialists).size !== specialists.length ||
    !specialists.every((source) => specialistSources.includes(source))
  )
    return
  return requiredReviews(specialists, securityRequired)
}

function location(value: unknown) {
  if (!object(value)) return
  const { path, side, line } = value
  if (
    !text(path) ||
    (side !== 'old' && side !== 'new') ||
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line < 1
  )
    return
  return { path, side, line } as const
}

export function reviewBuild(current: Record<string, unknown>) {
  const { entry, round, head, base, approval, mergeBase, promptVersion } =
    current
  return { entry, round, head, base, approval, mergeBase, promptVersion }
}

export type Family = 'claude' | 'astra'

export function reviewRoute(
  input: unknown,
  securityRequired = false,
  retainBoth = false,
) {
  if (!object(input)) return
  const { builder, riskPaths } = input
  if (!Array.isArray(riskPaths) || !riskPaths.every(text)) return
  const reviewer =
    builder === 'unknown'
      ? input.reviewer
      : builder === 'astra'
        ? 'claude'
        : builder === 'claude'
          ? 'astra'
          : undefined
  if (reviewer !== 'claude' && reviewer !== 'astra') return
  const families: Family[] =
    riskPaths.length || securityRequired || retainBoth
      ? ['claude', 'astra']
      : [reviewer]
  return {
    builder,
    reviewer,
    riskPaths,
    reason: riskPaths.length
      ? 'high risk'
      : securityRequired
        ? 'security required'
        : retainBoth
          ? 'two-family correction'
          : builder === 'unknown'
            ? 'explicit choice'
            : 'model inversion',
    families,
  } as const
}

export function review(input: unknown) {
  if (!object(input) || !object(input.current) || !object(input.reports))
    return { verdict: 'ask', reason: 'Missing review input' }
  const { current, reports } = input
  const roles = selected(current)
  if (!roles) return { verdict: 'ask', reason: 'Invalid current build' }
  const route = reviewRoute(
    current.route,
    current.securityRequired === true,
    current.retainBoth === true,
  )
  if (!isDeepStrictEqual(current.route, route))
    return { verdict: 'ask', reason: 'Invalid review route' }
  const sources = []
  const counts = { critical: 0, high: 0, medium: 0, low: 0 }
  const routes = new Set<string>()
  const findings = []
  for (const role of roles) {
    for (const family of route?.families ?? [undefined]) {
      const source = family ? `${family}:${role}` : role
      sources.push(source)
      const report = reports[source]
      if (!object(report) || report.family !== family)
        return { verdict: 'ask', reason: `Missing or incomplete ${source}` }
      const checked = checkReport(current, role, report)
      if (typeof checked === 'string')
        return {
          verdict: 'ask',
          reason: family ? `${source}: ${checked}` : checked,
        }
      for (const finding of checked) {
        const { severity, route } = finding
        findings.push({ source, ...finding })
        counts[severity]++
        if (severity === 'critical' || severity === 'high') routes.add(route)
      }
    }
  }
  const verdict =
    ['ask', 'replan', 'correct'].find((route) => routes.has(route)) ?? 'pass'
  return {
    verdict,
    counts,
    sources,
    findings,
    build: reviewBuild(current),
  }
}

export function checkReport(
  current: Record<string, unknown>,
  source: string,
  report: unknown,
) {
  const { mergeBase, promptVersion, base, changedLines } = current
  if (
    !object(report) ||
    report.version !== 2 ||
    report.source !== source ||
    report.status !== 'complete' ||
    !Array.isArray(report.findings)
  )
    return `Missing or incomplete ${source}`
  if (
    !revision(mergeBase) ||
    promptVersion !== base ||
    Object.entries(reviewBuild(current)).some(
      ([field, value]) => report[field] !== value,
    )
  )
    return `Stale ${source}`
  if (!Array.isArray(changedLines)) return 'Missing measured changes'
  const ranges = []
  for (const item of changedLines) {
    const start = location(item)
    if (!start) return 'Invalid measured location'
    const end = item.end === undefined ? start.line : item.end
    if (!Number.isSafeInteger(end) || end < start.line)
      return 'Invalid measured range'
    ranges.push({ ...start, end })
  }
  const seen = new Set<string>()
  const blockers = new Set<string>()
  const findings = []
  for (const finding of report.findings) {
    if (!object(finding)) return `Invalid ${source} finding`
    const { id, severity, route, evidence, failure, suggestion } = finding
    const at = location(finding.location)
    if (
      !at ||
      !ranges.some(
        ({ path, side, line, end }) =>
          path === at.path &&
          side === at.side &&
          line <= at.line &&
          at.line <= end,
      ) ||
      !text(failure) ||
      !text(suggestion) ||
      !text(id) ||
      seen.has(id) ||
      !text(evidence) ||
      (severity !== 'critical' &&
        severity !== 'high' &&
        severity !== 'medium' &&
        severity !== 'low') ||
      (route !== 'ask' && route !== 'replan' && route !== 'correct')
    )
      return `Invalid ${source} finding`
    seen.add(id)
    findings.push({
      id,
      severity,
      route,
      evidence,
      location: at,
      failure,
      suggestion,
    } as const)
    if (severity === 'critical' || severity === 'high') {
      blockers.add(id)
    }
  }
  if (
    source === 'requirements_review' &&
    !covered(current, report.coverage, blockers)
  )
    return 'Invalid or incomplete requirement evidence'
  return findings
}

export async function runReview(command: (input: unknown) => unknown) {
  const raw = readFileSync(0, 'utf8')
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const result = JSON.stringify(await command(input))
  const file = process.env.NIGEL_RESULT_FILE
  if (file) writeFileSync(file, result)
  console.log(result)
}
