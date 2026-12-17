import { readFileSync } from 'node:fs'
import {
  observe,
  type Page,
  readEvidence,
  repositoryName,
} from './eligibility.ts'
import { decide } from './merge-decision.ts'

function replay() {
  const number = Number(process.argv[2])
  const text = new TextDecoder('utf-8', { fatal: true })
    .decode(readFileSync(0))
    .trim()
  const input = JSON.parse(text)
  if (
    process.argv.length !== 3 ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    JSON.stringify(input) !== text
  )
    throw Error('Invalid replay')
  const page: Page = input.page
  const current = observe(page, number)
  const {
    reasons,
    revision: { url, branch, base, head, merge, tree },
  } = current
  if (new Set([base, head, merge, tree]).size !== 4)
    reasons.push({
      status: 'unknown',
      reason: 'Conflicting Git object identity',
      url,
    })
  const { nameWithOwner, pullRequest } = page.data.repository
  const source = pullRequest.headRepository?.nameWithOwner
  if (!repositoryName(source))
    reasons.push({
      status: 'unknown',
      reason: 'Missing or invalid head repository',
      url,
    })
  else if (source !== nameWithOwner)
    reasons.push({ status: 'blocked', reason: 'PR from a fork', url })
  if (branch && branch !== 'main')
    reasons.push({ status: 'blocked', reason: 'Target is not main', url })
  if (current.authority !== 'denied')
    reasons.push({
      status: 'unknown',
      reason: 'Cannot rule out observer merge authority',
      url,
    })
  if (current.reviewRequests)
    reasons.push({ status: 'unknown', reason: 'Open review invitation', url })
  if (!current.canonicalReviews)
    reasons.push({
      status: 'unknown',
      reason: 'Unverified PR review identity',
      url,
    })
  if (!current.reviewChronology)
    reasons.push({
      status: 'unknown',
      reason: 'Inconsistent review chronology',
      url,
    })
  if (!current.humanApproval)
    reasons.push({
      status: 'unknown',
      reason: 'Missing human approval of the reviewed head',
      url,
    })
  if (Object.keys(input).some((key) => key !== 'page' && key !== 'evidence'))
    reasons.push({ status: 'unknown', reason: 'Unexpected replay fields', url })
  // Why: decide checks each outcome against the exact revision even if another field is invalid.
  if (!readEvidence(input.evidence))
    reasons.push({
      status: 'unknown',
      reason: 'Invalid integration evidence',
      url,
    })
  const result = decide(current, input.evidence)
  return {
    ...result,
    status: result.status === 'eligible' ? 'would-merge' : result.status,
  }
}

try {
  console.log(JSON.stringify(replay()))
} catch {
  console.log(
    JSON.stringify({
      status: 'unknown',
      authority: 'unknown',
      revision: null,
      reasons: [
        { status: 'unknown', reason: 'Invalid PR number or replay input' },
      ],
    }),
  )
}
