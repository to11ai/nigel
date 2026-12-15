import { readFileSync, writeFileSync } from 'node:fs'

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
    !specialists.every((source) =>
      [
        'adversarial_review',
        'ux_review',
        'comment_review',
        'ci_security_review',
        'integrity_review',
      ].includes(source),
    )
  )
    return
  return reviewSources(specialists, securityRequired)
}

export function reviewSources(
  specialists: string[],
  securityRequired: boolean,
) {
  const sources = ['standards_review', 'requirements_review', ...specialists]
  if (securityRequired) sources.push('security')
  return sources
}

export function review(input: unknown) {
  if (!object(input) || !object(input.current) || !object(input.reports))
    return { verdict: 'ask', reason: 'Missing review input' }
  const { current, reports } = input
  const sources = selected(current)
  if (!sources) return { verdict: 'ask', reason: 'Invalid current build' }
  const { entry, round, head, base, approval } = current
  const counts = { critical: 0, high: 0, medium: 0, low: 0 }
  const routes = new Set<string>()
  const findings: {
    source: string
    id: string
    severity: string
    route: string
    evidence: string
  }[] = []
  for (const source of sources) {
    const checked = checkReport(current, source, reports[source])
    if (typeof checked === 'string') return { verdict: 'ask', reason: checked }
    for (const { id, severity, route, evidence } of checked) {
      findings.push({ source, id, severity, route, evidence })
      counts[severity]++
      if (severity === 'critical' || severity === 'high') routes.add(route)
    }
  }
  const verdict =
    ['ask', 'replan', 'correct'].find((route) => routes.has(route)) ?? 'pass'
  return {
    verdict,
    counts,
    sources,
    findings,
    build: { entry, round, head, base, approval },
  }
}

export function checkReport(
  current: Record<string, unknown>,
  source: string,
  report: unknown,
) {
  const { entry, round, head, base, approval } = current
  if (
    !object(report) ||
    report.version !== 1 ||
    report.source !== source ||
    report.status !== 'complete' ||
    !Array.isArray(report.findings)
  )
    return `Missing or incomplete ${source}`
  if (
    report.entry !== entry ||
    report.round !== round ||
    report.head !== head ||
    report.base !== base ||
    report.approval !== approval
  )
    return `Stale ${source}`
  const seen = new Set<string>()
  const blockers = new Set<string>()
  const findings = []
  for (const finding of report.findings) {
    if (!object(finding)) return `Invalid ${source} finding`
    const { id, severity, route, evidence } = finding
    if (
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
    findings.push({ id, severity, route, evidence } as const)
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
