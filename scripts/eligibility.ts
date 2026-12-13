import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { decide, type Evidence, type Reason } from './merge-decision.ts'

const query = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner defaultBranchRef { name } viewerPermission
    pullRequest(number:$number) {
      number url updatedAt state isDraft mergeStateStatus baseRefName baseRefOid headRefOid
      baseRef { target { oid } } headRef { target { oid } }
      potentialMergeCommit { oid tree { oid } parents(first:2) { totalCount nodes { oid } } }
      closingIssuesReferences(first:100) { totalCount nodes {
        ...Dependencies parent { ...Dependencies parent { url } }
      } }
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) { totalCount nodes {
          ... on CheckRun { name status conclusion isRequired(pullRequestNumber:$number) }
          ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
        } }
      } } } }
      reviewDecision reviewRequests(first:1) { totalCount }
      reviews(first:100) { totalCount nodes { state url } }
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
type Check =
  | {
      isRequired: boolean
      name: string
      status: string
      conclusion: string | null
    }
  | { isRequired: boolean; context: string; state: string }
type Page = {
  errors?: unknown
  data: {
    repository: {
      nameWithOwner: string
      defaultBranchRef: { name: string }
      viewerPermission: string
      pullRequest: {
        number: number
        updatedAt: string
        headRef: { target: Commit } | null
        baseRef: { target: Commit } | null
        url: string
        state: string
        isDraft: boolean
        mergeStateStatus: string
        baseRefName: string
        baseRefOid: string
        headRefOid: string
        potentialMergeCommit:
          | (Commit & { tree: Commit; parents: Connection<Commit> })
          | null
        closingIssuesReferences: Connection<
          Issue & {
            parent: (Issue & { parent: { url: string } | null }) | null
          }
        >
        commits: {
          nodes: {
            commit: Commit & {
              statusCheckRollup: { contexts: Connection<Check> } | null
            }
          }[]
        }
        reviews: Connection<{ state: string; url: string }>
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

function observe(page: Page, number: number) {
  if (page.errors || !page.data?.repository?.pullRequest)
    throw Error('Incomplete GitHub response')
  const repo = page.data.repository
  const pr = repo.pullRequest
  const { url, potentialMergeCommit: merge } = pr
  if (
    pr.number !== number ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo.nameWithOwner) ||
    url !== `https://github.com/${repo.nameWithOwner}/pull/${number}`
  )
    throw Error('Unexpected GitHub pull request')
  const revision = {
    url,
    updatedAt: pr.updatedAt,
    branch: pr.baseRefName,
    base: pr.baseRefOid,
    head: pr.headRefOid,
    merge: merge?.oid ?? '',
    tree: merge?.tree?.oid ?? '',
  }
  const reasons: Reason[] = []
  function unknown(reason: string) {
    reasons.push({ status: 'unknown', reason, url })
  }
  function block(reason: string, link = url) {
    reasons.push({ status: 'blocked', reason, url: link })
  }
  function read<T>(name: string, connection: Connection<T> | undefined) {
    if (
      !Array.isArray(connection?.nodes) ||
      connection.nodes.length !== connection.totalCount
    )
      unknown(`Incomplete ${name}`)
    return connection?.nodes ?? []
  }
  const parents = read('merge parents', merge?.parents)
  if (
    parents.length !== 2 ||
    parents[0]?.oid !== revision.base ||
    parents[1]?.oid !== revision.head
  )
    unknown('Missing or stale merge parents')
  if (pr.state !== 'OPEN') block('PR is not open')
  if (pr.isDraft) block('Draft PR')
  else if (pr.isDraft !== false) unknown('Missing draft state')
  if (
    pr.headRef?.target?.oid !== revision.head ||
    pr.baseRef?.target?.oid !== revision.base
  )
    unknown('Missing or stale branch tip')
  if (pr.baseRefName !== repo.defaultBranchRef?.name)
    block('Target is not the default base')
  if (['BEHIND', 'BLOCKED', 'DIRTY', 'DRAFT'].includes(pr.mergeStateStatus))
    block(`GitHub merge state: ${pr.mergeStateStatus}`)
  else if (pr.mergeStateStatus !== 'CLEAN')
    unknown('GitHub has not established a clean merge')
  const issues = read('closing issues', pr.closingIssuesReferences)
  if (!issues.length) unknown('No closing issue to check for blockers')
  function dependencies(issue: Issue) {
    if (!issue.url) unknown('Missing issue identity')
    for (const dependency of read('dependencies', issue.blockedBy)) {
      if (!dependency.url) unknown('Missing blocker identity')
      if (dependency.state === 'OPEN')
        block(`Open blocker of ${issue.url}`, dependency.url)
      else if (dependency.state !== 'CLOSED')
        unknown('Incomplete blocker state')
    }
  }
  for (const issue of issues) {
    dependencies(issue)
    if (issue.parent) dependencies(issue.parent)
    if (issue.parent !== null && issue.parent?.parent !== null)
      unknown('Incomplete issue ancestry')
  }
  const commit = pr.commits?.nodes[0]?.commit
  if (commit?.oid !== revision.head)
    unknown('Checks do not identify the current head')
  else {
    const checks = read('checks', commit.statusCheckRollup?.contexts)
    if (!checks.some((c) => 'name' in c && c.name === 'check' && c.isRequired))
      unknown('Missing required check job')
    for (const check of checks) {
      const name = 'name' in check ? check.name : check.context
      if (!name || typeof check.isRequired !== 'boolean')
        unknown('Incomplete check identity or requirement')
      if (!check.isRequired && name !== 'check') continue
      if ('name' in check && check.status !== 'COMPLETED')
        unknown(`Incomplete check ${name}`)
      const state = 'name' in check ? check.conclusion : check.state
      if (state !== 'SUCCESS')
        block(`Required check ${name}: ${state ?? 'pending'}`, `${url}/checks`)
    }
  }
  if (
    pr.reviewRequests?.totalCount > 0 ||
    pr.reviewDecision === 'REVIEW_REQUIRED'
  )
    block('Requested review outstanding')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') block('Changes requested')
  if (
    pr.reviewRequests?.totalCount !== 0 &&
    !(pr.reviewRequests?.totalCount > 0)
  )
    unknown('Missing review request count')
  if (
    pr.reviewDecision !== null &&
    !['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(
      pr.reviewDecision,
    )
  )
    unknown('Missing review decision')
  for (const review of read('reviews', pr.reviews)) {
    if (review.state === 'CHANGES_REQUESTED')
      block('Reviewer objection needs withdrawal by its author', review.url)
    else if (review.state === 'DISMISSED')
      unknown('Dismissal does not establish withdrawal')
    else if (!['APPROVED', 'COMMENTED'].includes(review.state) || !review.url)
      unknown('Incomplete review')
  }
  for (const thread of read('review threads', pr.reviewThreads)) {
    if (thread.isResolved === false)
      block('Unresolved review thread', thread.comments?.nodes[0]?.url)
    else if (thread.isResolved !== true || !thread.comments?.nodes[0]?.url)
      unknown('Incomplete review thread')
  }
  const authority: 'denied' | 'unknown' = ['READ', 'TRIAGE'].includes(
    repo.viewerPermission,
  )
    ? 'denied'
    : 'unknown'
  return { revision, reasons, authority }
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
  if (
    Object.keys(data).sort().join(' ') !==
      'checks confirmations dependencies reviews revision' ||
    Object.keys(data.revision).sort().join(' ') !==
      'base branch head merge tree updatedAt url'
  )
    return
  return data
}

function line(text: string) {
  console.log(text.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' '))
}

const json = process.argv.includes('--json')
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
  const raw = values.replay
    ? readFileSync(0, 'utf8')
    : execFileSync(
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
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      )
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
  if (json) console.log(JSON.stringify(result))
  else {
    const { url, branch, base, head, merge, tree } = result.revision
    line(`${result.status}: ${url}; merge authority: ${result.authority}`)
    line(`PR updated ${result.revision.updatedAt}`)
    line(`Base ${branch} ${base}; head ${head}`)
    line(`Merge ${merge || 'unknown'}; tree ${tree || 'unknown'}`)
    for (const { status, reason, url } of result.reasons)
      line(`${status}: ${reason} | ${url}`)
  }
  if (result.status !== 'eligible') process.exitCode = 1
} catch {
  const reason =
    'Incomplete GitHub observation. Check access and usage: pnpm eligibility <PR> [--replay] [--json]'
  console.log(
    json
      ? JSON.stringify({
          status: 'unknown',
          authority: 'unknown',
          reasons: [{ status: 'unknown', reason }],
        })
      : `unknown: ${reason}`,
  )
  process.exitCode = 1
}
