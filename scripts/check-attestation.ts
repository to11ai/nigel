import { isDeepStrictEqual as same } from 'node:util'
import type { MessagePort } from 'node:worker_threads'
import { readAttestation } from './attestation.ts'
import { lookup } from './attestation-service.ts'
import { measure } from './measure.ts'
import {
  type Family,
  object,
  requiredReviews,
  reviewRoute,
  specialistSources,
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
export async function checkAttestation(
  reader: MessagePort,
  event: Revision,
  current: () => Promise<unknown>,
) {
  const { repository, pr, entry, round, target, base, head, tree } = event
  const revision = { repository, pr, entry, round, target, base, head, tree }
  try {
    const { report } = await measure(base, head)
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
    return result.structure === 'valid' ? 'pass' : 'fail'
  } catch {
    return 'unverified'
  }
}
