export const revisionFields = [
  'url',
  'updatedAt',
  'branch',
  'head',
  'base',
  'merge',
  'tree',
] as const
export const requirements = [
  'checks',
  'dependencies',
  'confirmations',
  'reviews',
] as const
type Revision = Record<(typeof revisionFields)[number], string>

export type Reason = {
  status: 'blocked' | 'unknown'
  reason: string
  url: string
}
type Observation = {
  revision: Revision
  reasons: readonly Reason[]
  authority: 'denied' | 'unknown'
}

type Outcome = 'passed' | 'failed' | 'unknown'
export type Evidence = { revision: Revision } & Record<
  (typeof requirements)[number],
  Outcome
>

export function decide(
  { revision, reasons: observed, authority }: Observation,
  evidence?: Evidence,
) {
  const reasons = [...observed]
  const { url } = revision
  let current = true
  for (const key of revisionFields) {
    const valid =
      key === 'updatedAt'
        ? /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(revision[key])
        : key === 'url' || key === 'branch'
          ? revision[key]?.trim()
          : /^[a-f0-9]{40}$/.test(revision[key])
    if (!valid || (evidence && revision[key] !== evidence.revision?.[key])) {
      current = false
      reasons.push({
        status: 'unknown',
        reason: `Missing or stale ${key}`,
        url,
      })
    }
  }
  for (const key of requirements) {
    const outcome = current ? evidence?.[key] : undefined
    if (outcome !== 'passed')
      reasons.push({
        status: outcome === 'failed' ? 'blocked' : 'unknown',
        reason: `Integration ${key}: ${outcome === 'failed' ? 'failed' : 'unverified'}`,
        url,
      })
  }
  const status = reasons.some((r) => r.status === 'blocked')
    ? 'blocked'
    : reasons.length
      ? 'unknown'
      : 'eligible'
  return { status, revision, authority, reasons }
}
