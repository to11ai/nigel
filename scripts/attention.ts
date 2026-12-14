import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  observe,
  type Page as PullPage,
  github as pullRequest,
} from './eligibility.ts'
import {
  github,
  openDecision,
  type Page,
  printLine,
  read,
  report,
  stackedClaims,
  templateReferences,
} from './ready.ts'

const query = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner
    pullRequest(number:$number) {
      number state baseRefName headRefName headRefOid isCrossRepository
      headRef { target { oid } }
      closingIssuesReferences(first:100) {
        totalCount nodes {
          number url state stateReason assignees { totalCount }
          closedByPullRequestsReferences(first:100, includeClosedPrs:false) {
            totalCount nodes { url state }
          }
        }
      }
    }
  }
}`

type MergePage = {
  errors?: unknown
  data: {
    repository: {
      nameWithOwner: string
      pullRequest: {
        number: number
        state: string
        baseRefName: string
        headRefName: string
        headRefOid: string
        isCrossRepository: boolean
        headRef: { target: { oid: string } } | null
        closingIssuesReferences: {
          totalCount: number
          nodes: {
            number: number
            url: string
            state: string
            stateReason: string | null
            assignees: { totalCount: number }
            closedByPullRequestsReferences: {
              totalCount: number
              nodes: { url: string; state: string }[]
            }
          }[]
        }
      }
    }
  }
}

function mergedPull(number: number): MergePage {
  return JSON.parse(
    execFileSync(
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
      { encoding: 'utf8' },
    ),
  )
}

type Action = {
  reason: string
  url: string
  status?: 'unknown' | 'blocked'
  head?: string
}
type Group =
  | 'human'
  | 'verification'
  | 'review'
  | 'unknown'
  | 'work'
  | 'ready'
  | 'blocked'
  | 'completed'
  | 'available'
  | 'stack'
  | 'stale'
  | 'cleanup'
  | 'keep'

function attention(
  snapshot: ReturnType<typeof read>,
  pulls: Record<number, PullPage>,
  merge?: { number: number; page: MergePage },
) {
  const queue: Record<Group, Action[]> = {
    human: [],
    verification: [],
    review: [],
    unknown: [],
    work: [],
    ready: [],
    blocked: [],
    completed: [],
    available: [],
    stack: [],
    stale: [],
    cleanup: [],
    keep: [],
  }
  const { name, issues, recent } = snapshot
  const tracker = `https://github.com/${name}/issues`
  const open = new Set(Array.from(issues.keys(), (n) => `${tracker}/${n}`))
  const completions = new Map<string, string>()
  const closures = new Map<string, string>()
  if (
    !recent ||
    !Array.isArray(recent.nodes) ||
    recent.nodes.length !== Math.min(50, recent.totalCount) ||
    new Set(recent.nodes.map((c) => c?.url)).size !== recent.nodes.length
  ) {
    queue.unknown.push({
      url: tracker,
      reason: 'Incomplete recent issue evidence',
    })
  } else
    for (const item of recent.nodes) {
      if (
        !item?.url ||
        item.state !== 'CLOSED' ||
        !item.stateReason ||
        open.has(item.url)
      )
        queue.unknown.push({
          url: item?.url || tracker,
          reason: 'Inconsistent closure evidence',
        })
      else {
        closures.set(item.url, item.stateReason)
        if (item.stateReason === 'COMPLETED')
          completions.set(item.url, 'Completed issue')
      }
    }
  const rows = report(snapshot)
  if (merge) reconcile(snapshot, rows, merge, completions, closures, queue)
  for (const row of rows) {
    const issue = issues.get(row.number)
    if (!issue) throw Error('Missing issue')
    const url = `${tracker}/${row.number}`
    const group = row.status === 'claimed' ? 'work' : row.status
    queue[group].push({ url, reason: `${row.title}: ${row.reason}` })
    if (openDecision(issue) && group !== 'human')
      queue.human.push({ url, reason: 'Outstanding decision' })
    const { blockers, noBlockers } = templateReferences(issue.body, name)
    const native = issue.blockedBy.nodes.map(
      (b) =>
        `${b.repository.nameWithOwner === name ? '' : b.repository.nameWithOwner}#${b.number}`,
    )
    if (
      (blockers.size || noBlockers) &&
      (blockers.size !== native.length ||
        native.some((id) => !blockers.has(id)))
    ) {
      queue.human.push({
        url,
        reason: `Blocker conflict: prose ${[...blockers].join(', ') || 'none'}; GitHub ${native.join(', ') || 'none'}`,
      })
    }
    const { nodes, totalCount } = issue.subIssues
    if (!totalCount) continue
    let inconsistent = false
    for (const child of nodes ?? []) {
      const reason = closures.get(child?.url)
      if (
        reason &&
        (child.state !== 'CLOSED' || child.stateReason !== reason)
      ) {
        if (merge) throw Error(`Inconsistent child evidence for ${child.url}`)
        inconsistent = true
        completions.delete(child.url)
      }
    }
    if (
      inconsistent ||
      !Array.isArray(nodes) ||
      nodes.length !== totalCount ||
      new Set(nodes.map((c) => c?.url)).size !== totalCount ||
      nodes.some(
        (c) =>
          !c?.url ||
          !['OPEN', 'CLOSED'].includes(c.state) ||
          (c.state === 'CLOSED' && (!c.stateReason || open.has(c.url))),
      )
    ) {
      queue.unknown.push({ url, reason: 'Incomplete child evidence' })
      continue
    }
    const completed = nodes.filter(
      (c) => c.state === 'CLOSED' && c.stateReason === 'COMPLETED',
    )
    for (const child of completed)
      if (!merge || !completions.has(child.url))
        completions.set(child.url, `Completed child of #${row.number}`)
    if (completed.length === totalCount)
      queue.human.push({
        url,
        reason: 'All children completed; check parent criteria',
      })
  }
  for (const [url, reason] of completions) queue.completed.push({ url, reason })
  for (const { number, baseRefName } of snapshot.pulls) {
    const url = `https://github.com/${name}/pull/${number}`
    const page = pulls[number]
    const pr = page?.data?.repository?.pullRequest
    if (
      !page ||
      !pr ||
      page.data.repository.nameWithOwner !== name ||
      pr.url !== url ||
      pr.number !== number ||
      pr.baseRefName !== baseRefName ||
      pr.state !== 'OPEN'
    ) {
      queue.unknown.push({
        url,
        reason: 'Missing or inconsistent PR observation',
      })
      continue
    }
    const { groups, reviewRequests, revision } = observe(page, number)
    const { head } = revision
    for (const group of ['work', 'verification', 'review'] as const) {
      for (const action of groups[group])
        queue[
          group === 'work' && action.status === 'unknown' ? 'unknown' : group
        ].push({ ...action, head })
    }
    if (reviewRequests > 0)
      queue.review.push({
        url,
        head,
        reason: `Open review invitations: ${reviewRequests}`,
      })
    if (!groups.verification.length)
      queue.verification.push({
        url,
        head,
        status: 'unknown',
        reason: 'Verify integration and local checks before landing',
      })
  }
  return queue
}

function reconcile(
  { name, base, issues, pulls }: ReturnType<typeof read>,
  rows: ReturnType<typeof report>,
  { number, page }: { number: number; page: MergePage },
  completions: Map<string, string>,
  closures: Map<string, string>,
  queue: Record<Group, Action[]>,
) {
  const repo = page.data.repository
  const pr = repo.pullRequest
  const root = `https://github.com/${name}`
  const url = `${root}/pull/${number}`
  if (
    page.errors ||
    repo.nameWithOwner !== name ||
    pr?.number !== number ||
    pr.state !== 'MERGED' ||
    !pr.baseRefName ||
    pulls.some((p) => p.number === number)
  )
    throw Error(`Missing or inconsistent merge for ${url}`)
  const { nodes, totalCount } = pr.closingIssuesReferences
  if (
    !Array.isArray(nodes) ||
    nodes.length !== totalCount ||
    new Set(nodes.map((i) => i.url)).size !== totalCount
  )
    throw Error(`Incomplete closing links for ${url}`)
  const completed = new Set<number>()
  for (const issue of nodes) {
    const {
      url,
      number: id,
      state,
      stateReason,
      assignees,
      closedByPullRequestsReferences: claims,
    } = issue
    if (
      !Number.isInteger(id) ||
      url !== `${root}/issues/${id}` ||
      issues.has(id) !== (state === 'OPEN') ||
      !['OPEN', 'CLOSED'].includes(state) ||
      (state === 'CLOSED' && !stateReason) ||
      (closures.has(url) && closures.get(url) !== stateReason)
    )
      throw Error(`External or inconsistent closing issue ${url}`)
    if (
      !Number.isInteger(assignees.totalCount) ||
      !Array.isArray(claims.nodes) ||
      claims.nodes.length !== claims.totalCount ||
      claims.nodes.some(
        (p) => !p.url || !['OPEN', 'MERGED', 'CLOSED'].includes(p.state),
      ) ||
      new Set(claims.nodes.map((p) => p.url)).size !== claims.totalCount
    )
      throw Error(`Incomplete claims for ${url}`)
    if (state === 'CLOSED' && stateReason) closures.set(url, stateReason)
    if (state !== 'CLOSED' || stateReason !== 'COMPLETED') {
      queue.human.push({
        url,
        reason: `Closing link from #${number} without completion`,
      })
      continue
    }
    completed.add(id)
    completions.set(url, `Completed issue linked to merged PR #${number}`)
    if (assignees.totalCount)
      queue.stale.push({
        url,
        reason: `Current assignees on completed #${id}: ${assignees.totalCount}`,
      })
    // GitHub returns merged PRs even with includeClosedPrs:false.
    for (const claim of claims.nodes)
      if (claim.state === 'OPEN')
        queue.stale.push({
          url: claim.url,
          reason: `Open claim on completed #${id}`,
        })
  }
  for (const row of rows) {
    const url = `${root}/issues/${row.number}`
    let issue = issues.get(row.number)
    const body = issue?.body ?? ''
    while (row.status === 'ready' && issue) {
      const dependency = issue.blockedBy.nodes.find(
        (b) => b.repository.nameWithOwner === name && completed.has(b.number),
      )
      if (dependency) {
        queue.available.push({
          url,
          reason: `Ready after #${dependency.number}; base ${row.base}`,
        })
        break
      }
      issue =
        issue.parent?.repository.nameWithOwner === name
          ? issues.get(issue.parent.number)
          : undefined
    }
    for (const marker of body.matchAll(/^Stack base: #(\d+)\s*$/gim)) {
      if (!completed.has(Number(marker[1]))) continue
      queue.stack.push({
        url,
        reason: `Recheck stack base #${marker[1]} against ${pr.baseRefName}`,
      })
      break
    }
  }
  const branch = pr.headRefName
  let active = queue.stack.length > 0
  for (const pull of pulls) {
    const url = `${root}/pull/${pull.number}`
    if (pull.baseRefName !== base)
      for (const id of new Set(stackedClaims(pull.body, name)))
        if (completed.has(id))
          queue.stale.push({ url, reason: `Stack claim on completed #${id}` })
    if (pr.isCrossRepository !== false || branch === base) continue
    if (pull.baseRefName === branch) {
      active = true
      queue.stack.push({
        url,
        reason: `Revalidate ${branch} against ${pr.baseRefName} before retargeting`,
      })
    }
    if (!pull.isCrossRepository && pull.headRef?.name === branch) active = true
  }
  if (
    pr.isCrossRepository === false &&
    branch &&
    branch !== base &&
    pr.baseRefName === base &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pr.headRefOid) &&
    pr.headRef?.target?.oid === pr.headRefOid &&
    !active
  )
    queue.cleanup.push({
      url,
      head: pr.headRefOid,
      reason: `Review cleanup of ${branch}; verify before deleting`,
    })
  else
    queue.keep.push({
      url,
      reason: `Preserve ${branch}: active, missing or unverified branch`,
    })
}

function printJson(value: unknown) {
  console.log(
    JSON.stringify(value).replace(
      /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  )
}

const json = process.argv.includes('--json')
try {
  const { values } = parseArgs({
    options: {
      json: { type: 'boolean' },
      replay: { type: 'boolean' },
      merged: { type: 'string' },
    },
  })
  const replay:
    | { pages: Page[]; pulls: Record<number, PullPage>; merged?: MergePage }
    | undefined = values.replay
    ? JSON.parse(readFileSync(0, 'utf8'))
    : undefined
  if (values.replay && !Array.isArray(replay?.pages))
    throw Error('Missing issue pages')
  const snapshot = read(
    replay ? () => replay.pages.shift() : (cursor) => github(cursor, true),
  )
  if (replay?.pages.length) throw Error('Extra issue pages')
  let merge: { number: number; page: MergePage } | undefined
  if (values.merged !== undefined) {
    const number = Number(values.merged)
    if (!Number.isSafeInteger(number) || number <= 0)
      throw Error('Expected a merged PR number')
    const page = replay ? replay.merged : mergedPull(number)
    if (!page) throw Error('Missing merge observation')
    merge = { number, page }
  }
  const pulls = replay?.pulls ?? {}
  if (!replay)
    for (const { number } of snapshot.pulls) {
      const response = pullRequest(number)
      if (!response.stdout) continue
      try {
        const page: PullPage = JSON.parse(response.stdout)
        if (response.error || response.status !== 0) page.errors = true
        pulls[number] = page
      } catch {
        // A failed query leaves just this PR unknown.
      }
    }
  const queue = attention(snapshot, pulls, merge)
  if (json) printJson(queue)
  else
    for (const [group, actions] of Object.entries(queue))
      for (const { url, reason, status, head } of actions)
        printLine(
          `${group}${status ? ` (${status})` : ''}: ${reason} | ${url}${head ? ` @ ${head}` : ''}`,
        )
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error)
  if (json) printJson({ status: 'unknown', reason })
  else printLine(`unknown: ${reason}`)
  process.exitCode = 1
}
