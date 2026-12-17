import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  decide,
  type Evidence,
  type Reason,
  requirements,
  revisionFields,
} from './merge-decision.ts'

const query = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner defaultBranchRef { name } viewerPermission
    pullRequest(number:$number) {
      number url updatedAt state isDraft mergeStateStatus baseRefName baseRefOid headRefOid changedFiles
      headRepository { nameWithOwner }
      labels(first:100) { totalCount nodes { name } }
      baseRef { target { oid } }
      potentialMergeCommit { oid tree { oid } parents(first:2) { totalCount nodes { oid } } }
      closingIssuesReferences(first:100) { totalCount nodes {
        ...Dependencies parent { ...Dependencies parent { url } }
      } }
      headRef { target { oid ... on Commit { statusCheckRollup {
        contexts(first:100) { totalCount nodes {
          ... on CheckRun { id name status conclusion isRequired(pullRequestNumber:$number)
            checkSuite { checkRuns(first:100, filterBy:{checkType:ALL}) {
              totalCount nodes { id name conclusion url }
            } }
          }
          ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
        } }
      } } } }
      reviewDecision reviewRequests(first:1) { totalCount }
      dismissals: timelineItems(first:100,itemTypes:[REVIEW_DISMISSED_EVENT]) {
        filteredCount nodes { ... on ReviewDismissedEvent { previousReviewState createdAt review { url } } }
      }
      reviews(first:100) { totalCount nodes { state url submittedAt author { __typename ... on User { id } ... on Bot { id } } commit { oid } } }
      reviewThreads(first:100) { totalCount nodes { isResolved comments(first:1) { nodes { url } } } }
    }
  }
}
fragment Dependencies on Issue { url blockedBy(first:100) { totalCount nodes { url state } } }`

type Connection<T> = { nodes: T[]; totalCount: number }
type Commit = { oid: string }
type Issue = {
  url: string
  blockedBy: Connection<{ state: string; url: string }>
}
type CheckAttempt = {
  id: string
  name: string
  conclusion: string | null
  url: string
}
type Check =
  | {
      id: string
      checkSuite: {
        checkRuns: Connection<CheckAttempt>
      } | null
      isRequired: boolean
      name: string
      status: string
      conclusion: string | null
    }
  | { isRequired: boolean; context: string; state: string }
export type Page = {
  errors?: unknown
  data: {
    repository: {
      nameWithOwner: string
      defaultBranchRef: { name: string }
      viewerPermission: string
      pullRequest: {
        number: number
        updatedAt: string
        headRepository?: { nameWithOwner: string } | null
        headRef: {
          target:
            | (Commit & {
                statusCheckRollup: { contexts: Connection<Check> } | null
              })
            | null
        } | null
        baseRef: { target: Commit } | null
        url: string
        state: string
        isDraft: boolean
        labels: Connection<{ name: string }>
        mergeStateStatus: string
        baseRefName: string
        baseRefOid: string
        headRefOid: string
        changedFiles: number
        potentialMergeCommit:
          | (Commit & { tree: Commit; parents: Connection<Commit> })
          | null
        closingIssuesReferences: Connection<
          Issue & {
            parent: (Issue & { parent: { url: string } | null }) | null
          }
        >
        dismissals: {
          filteredCount: number
          nodes: {
            previousReviewState: string
            createdAt: string
            review: { url: string } | null
          }[]
        }
        reviews: Connection<{
          state: string
          url: string
          submittedAt: string
          author: { __typename: string; id?: string } | null
          commit: Commit | null
        }>
        reviewThreads: Connection<{
          isResolved: boolean
          comments: { nodes: { url: string }[] }
        }>
        reviewRequests: { totalCount: number }
        reviewDecision: string | null
      }
    }
  }
}

function identified(id: unknown) {
  return typeof id === 'string' && id.length > 0 && !/\s/.test(id)
}

function timestamp(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

// GitHub's CheckStatusState, CheckConclusionState and StatusState.
const jobStates = new Set([
  'REQUESTED',
  'QUEUED',
  'IN_PROGRESS',
  'COMPLETED',
  'WAITING',
  'PENDING',
])
const conclusions = new Set([
  'ACTION_REQUIRED',
  'TIMED_OUT',
  'CANCELLED',
  'FAILURE',
  'SUCCESS',
  'NEUTRAL',
  'SKIPPED',
  'STARTUP_FAILURE',
  'STALE',
])
const statusStates = new Set([
  'EXPECTED',
  'ERROR',
  'FAILURE',
  'PENDING',
  'SUCCESS',
])

function isJob(check: Check): check is Extract<Check, { name: string }> {
  return (
    'name' in check ||
    'checkSuite' in check ||
    'conclusion' in check ||
    'status' in check ||
    'id' in check
  )
}

export function repositoryName(value: unknown) {
  return typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value)
}

export function observe(
  page: Page,
  number: number,
  mode: 'eligibility' | 'prediction' = 'eligibility',
) {
  if (!page.data?.repository?.pullRequest)
    throw Error('Incomplete GitHub response')
  const repo = page.data.repository
  const pr = repo.pullRequest
  const { url, potentialMergeCommit: merge } = pr
  if (
    pr.number !== number ||
    !repositoryName(repo.nameWithOwner) ||
    url !== `https://github.com/${repo.nameWithOwner}/pull/${number}`
  )
    throw Error('Unexpected GitHub pull request')
  const revision = {
    url,
    updatedAt: typeof pr.updatedAt === 'string' ? pr.updatedAt : '',
    branch: typeof pr.baseRefName === 'string' ? pr.baseRefName : '',
    base: typeof pr.baseRefOid === 'string' ? pr.baseRefOid : '',
    head: typeof pr.headRefOid === 'string' ? pr.headRefOid : '',
    merge: typeof merge?.oid === 'string' ? merge.oid : '',
    tree: typeof merge?.tree?.oid === 'string' ? merge.tree.oid : '',
  }
  const work: Reason[] = []
  const verification: Reason[] = []
  const review: Reason[] = []
  let reasons = work
  function unknown(reason: string) {
    reasons.push({ status: 'unknown', reason, url })
  }
  function block(reason: string, link = url) {
    reasons.push({ status: 'blocked', reason, url: link })
  }
  function read<T>(name: string, connection: Connection<T> | undefined) {
    const nodes = Array.isArray(connection?.nodes)
      ? connection.nodes.filter(
          (node) => node !== null && typeof node === 'object',
        )
      : []
    if (
      !Array.isArray(connection?.nodes) ||
      nodes.length !== connection.nodes.length ||
      nodes.length !== connection.totalCount
    )
      unknown(`Incomplete ${name}`)
    return nodes
  }
  if (page.errors) unknown('Partial GitHub response')
  const parents = read('merge parents', merge?.parents)
  const matchingParents =
    parents.length === 2 &&
    parents[0]?.oid === revision.base &&
    parents[1]?.oid === revision.head
  if (!matchingParents) unknown('Missing or stale merge parents')
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') block('PR is not open')
  else if (pr.state !== 'OPEN') unknown('Missing or invalid PR state')
  if (pr.isDraft === true) block('Draft PR')
  else if (pr.isDraft !== false) unknown('Missing draft state')
  const labels = new Set<string>()
  for (const label of read('labels', pr.labels)) {
    if (typeof label.name !== 'string' || !label.name.trim()) {
      unknown('Missing label name')
      continue
    }
    const name = label.name.toLowerCase()
    if (labels.has(name)) unknown('Duplicate label')
    labels.add(name)
    if (name === 'hold') block('PR on hold')
  }
  if (pr.baseRef?.target?.oid !== revision.base)
    unknown('Missing or stale base branch tip')
  if (!revision.branch || !repo.defaultBranchRef?.name)
    unknown('Missing target or default branch')
  else if (revision.branch !== repo.defaultBranchRef.name)
    block('Target is not the default base')
  const issues = read('closing issues', pr.closingIssuesReferences)
  if (!issues.length) unknown('No closing issue to check for blockers')
  const closing = new Set<string>()
  const observed = new Map<string, string>()
  function dependencies(issue: Issue, parent: string | undefined) {
    if (!identified(issue.url)) unknown('Missing issue identity')
    const blockers = new Set<string>()
    for (const dependency of read('dependencies', issue.blockedBy)) {
      if (!identified(dependency.url)) unknown('Missing blocker identity')
      else if (blockers.has(dependency.url)) unknown('Duplicate blocker')
      else blockers.add(dependency.url)
      if (dependency.state === 'OPEN')
        block(
          `Open blocker of ${identified(issue.url) ? issue.url : url}`,
          dependency.url,
        )
      else if (dependency.state !== 'CLOSED')
        unknown('Incomplete blocker state')
    }
    // Siblings can repeat a parent, but must report the same prerequisites.
    const snapshot = JSON.stringify([parent, [...blockers].sort()])
    if (observed.has(issue.url) && observed.get(issue.url) !== snapshot)
      unknown('Conflicting issue ancestry or blockers')
    observed.set(issue.url, snapshot)
  }
  for (const issue of issues) {
    if (closing.has(issue.url)) unknown('Duplicate closing issue')
    closing.add(issue.url)
    dependencies(issue, issue.parent?.url)
    if (issue.parent) dependencies(issue.parent, issue.parent.parent?.url)
    if (issue.parent !== null && issue.parent?.parent !== null)
      unknown('Incomplete issue ancestry')
  }
  reasons = verification
  let pending = false
  const commit = pr.headRef?.target
  if (!commit || commit.oid !== revision.head)
    unknown('Checks do not identify the current head')
  else {
    const checks = read('checks', commit.statusCheckRollup?.contexts)
    if (!checks.some((c) => 'name' in c && c.name === 'check' && c.isRequired))
      unknown('Missing required check job')
    // Why: each job in a suite can report the same attempts independently.
    const rollup = new Set<string>()
    const optional = new Set<string>()
    const disputed = new Set<string>()
    const memberships = new Map<string, Set<string>[]>()
    const retained: CheckAttempt[] = []
    const contexts = new Set<string>()
    const matchedRequiredAttempts = new Set<string>()
    const required = new Set<string>(['check'])
    const attempts = new Map<
      string,
      { name: string; conclusion: string | null; suite: Set<string> }
    >()
    for (const check of checks) {
      const before = reasons.length
      const job = isJob(check)
      const raw = job ? check.name : check.context
      let name = typeof raw === 'string' && raw.trim() ? raw : ''
      if (!name || typeof check.isRequired !== 'boolean')
        unknown('Incomplete check identity or requirement')
      if (job) {
        const beforeRead = reasons.length
        const runs = read(
          `attempts for ${name || 'unnamed job'}`,
          check.checkSuite?.checkRuns,
        )
        const incomplete = reasons.length !== beforeRead
        const current = runs.filter((run) => run.id === check.id)
        // Why: a missing rollup name cannot erase a failed retry in the same suite.
        const matched = current[0]?.name
        if (
          !name &&
          identified(check.id) &&
          current.length === 1 &&
          typeof matched === 'string' &&
          matched.trim()
        )
          name = matched
        const mandatory = check.isRequired === true || name === 'check'
        // Why: the rollup can show only the retry even when the suite retains a failure.
        if ('context' in check || 'state' in check)
          unknown('Mixed job and status context')
        if (
          !jobStates.has(check.status) ||
          (check.conclusion !== null && !conclusions.has(check.conclusion)) ||
          (check.status === 'COMPLETED') !== (check.conclusion !== null)
        )
          unknown(`Inconsistent completion for ${name}`)
        if (mandatory) required.add(name)
        if (rollup.has(check.id)) {
          disputed.add(check.id)
          unknown(`Duplicate rollup job ${name}`)
        }
        rollup.add(check.id)
        if (
          !identified(check.id) ||
          current.length !== 1 ||
          current[0]?.name !== name ||
          current[0]?.conclusion !== check.conclusion
        )
          unknown(`Cannot verify current attempt for ${name}`)
        const beforeSuite = reasons.length
        const suite = new Set(runs.map((run) => run.id))
        if (suite.size !== runs.length)
          unknown(`Incomplete attempt for ${name}`)
        for (const id of suite) {
          if (!identified(id)) continue
          const lists = memberships.get(id)
          if (lists) lists.push(suite)
          else memberships.set(id, [suite])
        }
        // Each run belongs to one suite. A repeated list must match the whole prior set.
        const previous = attempts.get(check.id)?.suite
        for (const run of runs) {
          if (
            typeof run.name !== 'string' ||
            !run.name.trim() ||
            (run.conclusion !== null && !conclusions.has(run.conclusion))
          ) {
            unknown(`Incomplete attempt for ${name}`)
            continue
          }
          const known = identified(run.id)
          if (mandatory && run.name === name) {
            if (known) matchedRequiredAttempts.add(run.id)
            if ((!known || run.id !== check.id) && run.conclusion !== 'SUCCESS')
              retained.push(run)
          }
          if (!known) {
            unknown(`Incomplete attempt for ${name}`)
            continue
          }
          const prior = attempts.get(run.id)
          if (
            prior?.suite !== previous ||
            (previous && previous.size !== suite.size)
          )
            unknown(`Conflicting suite membership for ${name}`)
          if (
            prior &&
            (prior.name !== run.name || prior.conclusion !== run.conclusion)
          )
            unknown(`Conflicting check attempt for ${name}`)
          attempts.set(run.id, {
            name: run.name,
            conclusion: run.conclusion,
            suite,
          })
        }
        if (incomplete || reasons.length !== beforeSuite)
          for (const id of suite) disputed.add(id)
        if (!mandatory && reasons.length === before) optional.add(check.id)
      } else {
        if (!statusStates.has(check.state))
          unknown('Invalid status context state')
        const key = name.trim().toLowerCase()
        if (contexts.has(key)) unknown(`Duplicate status context ${name}`)
        contexts.add(key)
      }
      if (check.isRequired !== true && name !== 'check') continue
      const state = job ? check.conclusion : check.state
      if (
        !state ||
        !(job ? conclusions : statusStates).has(state) ||
        state === 'PENDING' ||
        state === 'EXPECTED' ||
        (job && check.status !== 'COMPLETED')
      ) {
        pending = true
        unknown(`Incomplete check ${name}`)
      } else if (state !== 'SUCCESS')
        block(
          `Required check ${name || '(unnamed)'}: ${state}`,
          `${url}/checks`,
        )
    }
    // A disputed run invalidates every overlapping list, including earlier reports.
    // Set iteration visits newly disputed IDs. Expand each list only once.
    const visited = new Set<Set<string>>()
    for (const id of disputed) {
      for (const suite of memberships.get(id) ?? []) {
        if (visited.has(suite)) continue
        visited.add(suite)
        for (const member of suite) disputed.add(member)
      }
    }
    // Why: a colliding optional ID cannot excuse a failure until both suites agree.
    for (const run of retained) {
      if (optional.has(run.id) && !disputed.has(run.id)) continue
      if (!run.conclusion) unknown(`Incomplete attempt for ${run.name}`)
      else
        block(
          `Required check ${run.name} also recorded ${run.conclusion}`,
          run.url,
        )
    }
    // Why: an attempt seen only under another job cannot establish a successful retry.
    for (const [id, run] of attempts) {
      if (
        !optional.has(id) &&
        !matchedRequiredAttempts.has(id) &&
        required.has(run.name) &&
        run.conclusion !== 'SUCCESS'
      )
        unknown(`Unverified attempt for ${run.name} in another suite`)
    }
  }
  if (pr.mergeStateStatus === 'BLOCKED' && pending)
    unknown('GitHub reports BLOCKED while checks are pending')
  else if (
    ['BEHIND', 'BLOCKED', 'DIRTY', 'DRAFT'].includes(pr.mergeStateStatus)
  )
    block(`GitHub merge state: ${pr.mergeStateStatus}`)
  else if (pr.mergeStateStatus === 'UNSTABLE')
    unknown('GitHub reports UNSTABLE without identifying the cause')
  else if (pr.mergeStateStatus !== 'CLEAN')
    unknown('GitHub has not established a clean merge')
  reasons = review
  if (pr.reviewDecision === 'REVIEW_REQUIRED')
    block('Requested review outstanding')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') block('Changes requested')
  if (
    !Number.isSafeInteger(pr.reviewRequests?.totalCount) ||
    pr.reviewRequests.totalCount < 0
  )
    unknown('Missing review request count')
  if (
    pr.reviewDecision !== null &&
    !['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(
      pr.reviewDecision,
    )
  )
    unknown('Missing review decision')
  const reviews = read('reviews', pr.reviews)
  const identities = new Map<string, (typeof reviews)[number]>()
  const conflicting = new Set<string>()
  for (const review of reviews) {
    const prior = identities.get(review.url)
    if (
      prior &&
      (prior.state !== review.state ||
        prior.author?.__typename !== review.author?.__typename ||
        prior.author?.id !== review.author?.id ||
        prior.commit?.oid !== review.commit?.oid ||
        prior.submittedAt !== review.submittedAt)
    )
      conflicting.add(review.url)
    identities.set(review.url, review)
  }
  const prefix = `${url}#pullrequestreview-`
  if (
    identities.size !== reviews.length ||
    reviews.some(
      (review) =>
        !identified(review.url) ||
        (review.url !== url &&
          !review.url.startsWith(`${url}#`) &&
          !review.url.startsWith(`${url}/reviews/`)),
    )
  )
    unknown('Missing or duplicate review identity')
  const dismissals = read('dismissal history', {
    totalCount: pr.dismissals?.filteredCount,
    nodes: pr.dismissals?.nodes,
  })
  function recorded(time: string) {
    return (
      typeof time === 'string' &&
      time <= revision.updatedAt &&
      Number.isFinite(Date.parse(time)) &&
      new Date(time).toISOString() === time.replace(/Z$/, '.000Z')
    )
  }
  if (
    dismissals.some(
      (event) =>
        !event.review?.url ||
        !reviews.some(
          (review) =>
            review.state === 'DISMISSED' && review.url === event.review?.url,
        ),
    )
  )
    unknown('Unmatched review dismissal')
  // Why: a missing review may be the objector's later approval.
  const completeHistory =
    !page.errors &&
    reviews.length === pr.reviews?.totalCount &&
    reviews.length === pr.reviews?.nodes?.length
  // Why: only the offline prediction discounts a disputed objection. Live eligibility keeps it visible.
  const history =
    mode === 'prediction'
      ? reviews.filter((review) => !conflicting.has(review.url))
      : reviews
  for (const review of history) {
    if (review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED') {
      let state = review.state
      let since = review.submittedAt
      if (state === 'DISMISSED') {
        const matches = dismissals.filter(
          (event) => event.review?.url === review.url,
        )
        const event = matches[0]
        if (
          matches.length !== 1 ||
          !event ||
          !['CHANGES_REQUESTED', 'APPROVED'].includes(
            event.previousReviewState,
          ) ||
          !(timestamp(event.createdAt) >= timestamp(review.submittedAt))
        ) {
          unknown('Cannot verify dismissed review')
          continue
        }
        state = event.previousReviewState
        since = event.createdAt
      }
      const reapproved =
        review.author &&
        identified(review.author.id) &&
        ['User', 'Bot'].includes(review.author.__typename) &&
        history.some(
          (later) =>
            later.state === 'APPROVED' &&
            later.author?.__typename === review.author?.__typename &&
            later.author?.id === review.author?.id &&
            later.commit?.oid === revision.head &&
            timestamp(later.submittedAt) > timestamp(since),
        )
      if (reapproved) continue
      if (state === 'APPROVED')
        unknown('Dismissed approval needs renewed review')
      else if (completeHistory)
        block('Reviewer objection needs withdrawal by its author', review.url)
      else
        reasons.push({
          status: 'unknown',
          reason: 'Incomplete history for reviewer objection',
          url: review.url || url,
        })
    } else if (!['APPROVED', 'COMMENTED'].includes(review.state) || !review.url)
      unknown('Incomplete review')
  }
  const threadLinks = new Set<string>()
  const discussion = `${url}#discussion_r`
  for (const thread of read('review threads', pr.reviewThreads)) {
    const comments = thread.comments?.nodes
    const link = comments?.[0]?.url
    if (thread.isResolved === false) block('Unresolved review thread', link)
    else if (thread.isResolved !== true) unknown('Incomplete review thread')
    if (
      !Array.isArray(comments) ||
      comments.length !== 1 ||
      typeof link !== 'string' ||
      !link.startsWith(discussion) ||
      !/^[1-9]\d*$/.test(link.slice(discussion.length)) ||
      threadLinks.has(link)
    )
      unknown('Missing or duplicate review thread identity')
    else threadLinks.add(link)
  }
  const authority: 'denied' | 'unknown' = ['READ', 'TRIAGE'].includes(
    repo.viewerPermission,
  )
    ? 'denied'
    : 'unknown'
  return {
    revision,
    matchingParents:
      parents.length === 2 &&
      merge?.parents?.totalCount === 2 &&
      parents.every((parent) => parent.oid)
        ? matchingParents
        : undefined,
    reasons: [...work, ...verification, ...review],
    groups: { work, verification, review },
    authority,
    reviewRequests: pr.reviewRequests?.totalCount,
    reviewChronology:
      recorded(revision.updatedAt) &&
      reviews.every((r) => recorded(r.submittedAt)) &&
      dismissals.every((event) => recorded(event.createdAt)),
    canonicalReviews: reviews.every(
      (r) =>
        identified(r.url) &&
        r.url.startsWith(prefix) &&
        /^[1-9]\d*$/.test(r.url.slice(prefix.length)),
    ),
    humanApproval: history.some(
      (r) =>
        r.state === 'APPROVED' &&
        r.author?.__typename === 'User' &&
        identified(r.author.id) &&
        r.commit?.oid === revision.head,
    ),
  }
}

function supplement(
  file: string,
  digest: string | undefined,
): Evidence | undefined {
  if (!digest) return
  const bytes = readFileSync(file)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) return
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
  const data = JSON.parse(text)
  // Why: JSON.parse silently keeps only the last of two contradictory fields.
  if (JSON.stringify(data) !== text) return
  return readEvidence(data)
}

export function readEvidence(data: Evidence): Evidence | undefined {
  if (
    !data?.revision ||
    Object.keys(data).length !== requirements.length + 1 ||
    !requirements.every((key) =>
      ['passed', 'failed', 'unknown'].includes(data[key]),
    ) ||
    Object.keys(data.revision).length !== revisionFields.length ||
    !revisionFields.every((key) => typeof data.revision[key] === 'string')
  )
    return
  return data
}

function line(text: string) {
  console.log(text.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' '))
}

export function printJson(value: unknown) {
  console.log(
    JSON.stringify(value).replace(
      /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  )
}

export function github(number: number, timeout?: number) {
  return spawnSync(
    'gh',
    [
      'api',
      'graphql',
      '-F',
      'owner={owner}',
      '-F',
      'name={repo}',
      '-F',
      `number=${number}`,
      '-f',
      `query=${query}`,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    },
  )
}

if (import.meta.main) {
  const json = process.argv.includes('--json')
  let reason =
    'Usage: pnpm eligibility <PR> [--replay] [--json] [--evidence <file> --trusted-sha256 <digest>]'
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        replay: { type: 'boolean' },
        evidence: { type: 'string' },
        'trusted-sha256': { type: 'string' },
      },
    })
    const number = Number(positionals[0])
    if (positionals.length !== 1 || !Number.isSafeInteger(number) || number < 1)
      throw Error('Invalid PR number')
    reason = values.replay
      ? 'Cannot read replay input'
      : 'GitHub query failed. Check gh access and the PR number.'
    const response = values.replay ? undefined : github(number)
    if (response && (response.error || response.status !== 0))
      throw Error(reason)
    const raw = response ? response.stdout : readFileSync(0, 'utf8')
    reason = 'Malformed or incomplete GitHub response for the requested PR'
    const observation = observe(JSON.parse(raw), number)
    let evidence: Evidence | undefined
    if (values.evidence && !values.replay) {
      try {
        evidence = supplement(values.evidence, values['trusted-sha256'])
      } catch {
        evidence = undefined
      }
      if (!evidence)
        observation.reasons.push({
          status: 'unknown',
          reason: 'Cannot verify supplemental evidence or trusted SHA-256',
          url: observation.revision.url,
        })
    }
    const result = decide(observation, evidence)
    if (json)
      console.log(
        JSON.stringify({
          ...result,
          reviewRequests: observation.reviewRequests,
        }),
      )
    else {
      const { url, branch, base, head, merge, tree } = result.revision
      line(`${result.status}: ${url}; merge authority: ${result.authority}`)
      line(`PR updated ${result.revision.updatedAt}`)
      if (observation.reviewRequests)
        line(`Open review invitations: ${observation.reviewRequests}`)
      line(`Base ${branch} ${base}; head ${head}`)
      line(`Merge ${merge || 'unknown'}; tree ${tree || 'unknown'}`)
      for (const { status, reason, url } of result.reasons)
        line(`${status}: ${reason} | ${url}`)
    }
    if (result.status !== 'eligible') process.exitCode = 1
  } catch {
    const url =
      'https://github.com/to11ai/nigel/blob/main/docs/agents/issue-tracker.md#merge-eligibility'
    console.log(
      json
        ? JSON.stringify({
            status: 'unknown',
            authority: 'unknown',
            reasons: [{ status: 'unknown', reason, url }],
          })
        : `unknown: ${reason} | ${url}`,
    )
    process.exitCode = 1
  }
}
