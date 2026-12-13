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
  templateReferences,
} from './ready.ts'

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

function attention(
  snapshot: ReturnType<typeof read>,
  pulls: Record<number, PullPage>,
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
  for (const row of report(snapshot)) {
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
    options: { json: { type: 'boolean' }, replay: { type: 'boolean' } },
  })
  const replay: { pages: Page[]; pulls: Record<number, PullPage> } | undefined =
    values.replay ? JSON.parse(readFileSync(0, 'utf8')) : undefined
  if (values.replay && !Array.isArray(replay?.pages))
    throw Error('Missing issue pages')
  const snapshot = read(
    replay ? () => replay.pages.shift() : (cursor) => github(cursor, true),
  )
  if (replay?.pages.length) throw Error('Extra issue pages')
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
  const queue = attention(snapshot, pulls)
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
