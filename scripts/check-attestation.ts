import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { MessagePort } from 'node:worker_threads'
import { readAttestation } from './attestation.ts'
import { lookup } from './attestation-service.ts'
import { baseText, measure, patch } from './measure.ts'
import {
  type Family,
  object,
  requiredReviews,
  reviewRoute,
  specialistSources,
  text,
} from './review.ts'
import { modelFor, riskPathsFor } from './review-source.ts'

type Revision = {
  repository: string
  pr: number
  target: string
  base: string
  head: string
  tree: string
  entry: number
  round: number
}

// The host supplies the read capability and current evidence separately from the event.
async function verify(
  reader: MessagePort,
  event: Revision,
  current: () => Promise<unknown>,
) {
  const { repository, pr, entry, round, target, base, head, tree } = event
  const revision = { repository, pr, entry, round, target, base, head, tree }
  try {
    const measured = await measure(base, head)
    const { report } = measured
    const record = await lookup(reader, { repository, pr, entry, round })
    if (!object(record)) return 'unverified'
    // Why: the head can move while measurement or lookup is in flight.
    const snapshot = await current()
    if (!object(snapshot)) return 'unverified'
    const {
      returning,
      securityRequired,
      route,
      steps,
      decision,
      approval,
      requirements,
      rules,
    } = snapshot
    if (
      !same(snapshot.revision, revision) ||
      snapshot.conclusion !== 'success' ||
      !object(decision) ||
      !Array.isArray(returning) ||
      !returning.every((role) => specialistSources.includes(role)) ||
      typeof securityRequired !== 'boolean'
    )
      return 'fail'

    const specialists = [...new Set([...report.specialists, ...returning])]
    const security = report.security || securityRequired
    const roles = requiredReviews(specialists, security)
    const reviewers = []
    let families: Family[] | undefined
    if (route === null) {
      if (!object(snapshot.models)) return 'fail'
      for (const id of roles)
        reviewers.push({ id, model: snapshot.models[id], findings: [] })
    } else {
      if (!object(route) || typeof route.retainBoth !== 'boolean') return 'fail'
      families = reviewRoute(
        { ...route, riskPaths: riskPathsFor(report.files) },
        security,
        route.retainBoth,
      )?.families
      if (!families) return 'fail'
      for (const role of roles) {
        for (const family of families)
          reviewers.push({
            id: `${family}:${role}`,
            model: modelFor(family, role),
            findings: [],
          })
      }
    }
    const outcomes = {
      suite: 'success',
      skills: report.evaluateSkills ? 'success' : 'skipped',
      ...Object.fromEntries(reviewers.map(({ id }) => [id, 'success'])),
    }
    if (!same(steps, outcomes)) return 'fail'
    const skip = (id: string) => ({
      id,
      status: 'skip',
      reason: 'not_selected',
    })
    const expected = {
      ...revision,
      approval,
      requirements,
      rules,
      families,
      reviewers,
      decision,
      checks: [
        { id: 'suite', status: 'pass' },
        report.evaluateSkills
          ? { id: 'skills', status: 'pass' }
          : skip('skills'),
        ...[...specialistSources, 'security']
          .filter((id) => !roles.includes(id))
          .map(skip),
      ],
    }
    const result = readAttestation(JSON.stringify({ record, expected }))
    return result.structure === 'valid' ? { measured, roles, expected } : 'fail'
  } catch {
    return 'unverified'
  }
}

export async function checkAttestation(...args: Parameters<typeof verify>) {
  const result = await verify(...args)
  return typeof result === 'string' ? result : 'pass'
}

const sources = ['adversarial_review', 'ci_security_review', 'integrity_review']
type Request = {
  source: string
  model: string
  instructions: string
  patch: string
  digest: string
}
type Review = {
  source: string
  digest?: string
  reusedFrom?: string
  action: 'ran' | 'reused' | 'not_selected' | 'failed'
  paidCalls: number | null
  costMicrosUSD: number | null
}

function amount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

export function independentCI(
  model: string,
  session: (request: Request, signal: AbortSignal) => Promise<unknown>,
  irrelevant: string[] = [],
) {
  const passes = new Map<string, { digest: string; head: string }>()
  const active = new Map<string, AbortController>()
  return async (
    reader: MessagePort,
    revision: Revision,
    current: () => Promise<unknown>,
  ) => {
    const event = { ...revision }
    const key = JSON.stringify([event.repository, event.pr])
    const controller = new AbortController()
    const previous = active.get(key)
    active.set(key, controller)
    previous?.abort()
    const { signal } = controller
    const reviews: Review[] = []
    const cancelled = { status: 'cancelled', reviews }
    try {
      const checked = await verify(reader, event, current)
      if (signal.aborted) return cancelled
      if (typeof checked === 'string') return { status: checked, reviews }
      const { measured, roles, expected } = checked
      const { repository, pr, target, base, rules, approval, requirements } =
        expected
      const { mergeBase, files } = measured.report
      // Why: a literal Git exclusion also drops children when a file becomes a directory.
      const protectedPaths = new Set(
        Object.values(measured.matches)
          .flat()
          .map((hit) => hit.path),
      )
      const exclude = files
        .filter(
          ({ path, pathHex }) =>
            !pathHex &&
            irrelevant.includes(path) &&
            !protectedPaths.has(path) &&
            !files.some((file) => file.path.startsWith(`${path}/`)),
        )
        .map((file) => file.path)
      const change = sources.some((source) => roles.includes(source))
        ? await patch(measured, { exclude })
        : ''
      if (signal.aborted) return cancelled
      const results = await Promise.allSettled(
        sources.map(async (source) => {
          const review: Review = {
            source,
            action: 'not_selected',
            paidCalls: 0,
            costMicrosUSD: 0,
          }
          reviews.push(review)
          if (!roles.includes(source)) return
          review.action = 'failed'
          const shared = baseText(base, 'scripts/review-prompts/shared.md')
          const role = baseText(base, `scripts/review-prompts/${source}.md`)
          if (!text(model) || !text(shared) || !text(role)) return
          const instructions = [shared, role].join('\n')
          const input = { source, model, instructions, patch: change }
          const digest = createHash('sha256')
            .update(
              JSON.stringify({
                repository,
                pr,
                target,
                base,
                mergeBase,
                rules,
                approval,
                requirements,
                irrelevant,
                input,
              }),
            )
            .digest('hex')
          review.digest = digest
          const previous = passes.get(source)
          if (previous?.digest === digest) {
            review.action = 'reused'
            review.reusedFrom = previous.head
            return
          }
          review.paidCalls = review.costMicrosUSD = null
          signal.throwIfAborted()
          const receipt = await session({ ...input, digest }, signal)
          if (!object(receipt)) return
          review.paidCalls = amount(receipt.paidCalls)
          review.costMicrosUSD = amount(receipt.costMicrosUSD)
          if (
            receipt.digest === digest &&
            receipt.model === model &&
            receipt.status === 'complete' &&
            same(receipt.findings, [])
          )
            review.action = 'ran'
        }),
      )
      if (signal.aborted) return cancelled
      if (results.some((result) => result.status === 'rejected'))
        return { status: 'unverified', reviews }
      if (reviews.some((review) => review.action === 'failed'))
        return { status: 'fail', reviews }
      const fresh = await verify(reader, event, current)
      if (signal.aborted) return cancelled
      if (typeof fresh === 'string') return { status: fresh, reviews }
      if (!same(fresh.expected, expected)) return { status: 'fail', reviews }
      for (const { source, digest, action } of reviews)
        if (digest && action === 'ran')
          passes.set(source, { digest, head: event.head })
      return { status: 'pass', reviews }
    } catch {
      return signal.aborted ? cancelled : { status: 'unverified', reviews }
    } finally {
      if (active.get(key) === controller) active.delete(key)
    }
  }
}
