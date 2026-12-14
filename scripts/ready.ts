import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const query = `query($owner:String!, $name:String!, $after: String, $first:Boolean!, $children:Boolean!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequests(states: OPEN, first: 100) @include(if:$first) {
      totalCount nodes { body ...Pull }
    }
    ... @include(if:$first) {
      recent: issues(states:CLOSED, first:50, orderBy:{field:UPDATED_AT,direction:DESC}) @include(if:$children) {
        totalCount nodes { url state stateReason }
      }
    }
    issues(states: OPEN, first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes {
        number title body parent { number repository { nameWithOwner } }
        subIssues(first:100) { totalCount nodes @include(if:$children) { url state stateReason } }
        assignees { totalCount }
        labels(first: 100) { totalCount nodes { name } }
        blockedBy(first: 100) { totalCount nodes { number state repository { nameWithOwner } } }
        closedByPullRequestsReferences(first: 100, includeClosedPrs: false) {
          totalCount nodes { ...Pull }
        }
      }
    }
  }
}
fragment Pull on PullRequest {
  number repository { nameWithOwner } baseRefName headRef { name } isCrossRepository state
}`

type Connection<T> = { totalCount: number; nodes: T[] }
type Progress = { url: string; state: string; stateReason: string | null }
type Reference = { number: number; repository: { nameWithOwner: string } }
type Pull = Reference & {
  baseRefName: string
  headRef: { name: string } | null
  isCrossRepository: boolean
  state: string
}
type Issue = {
  number: number
  title: string
  body: string
  parent: Reference | null
  subIssues: {
    totalCount: number
    nodes?: Progress[]
  }
  assignees: { totalCount: number }
  labels: Connection<{ name: string }>
  blockedBy: Connection<Reference & { state: string }>
  closedByPullRequestsReferences: Connection<Pull>
}
export type Page = {
  errors?: unknown
  data: {
    repository: {
      nameWithOwner: string
      defaultBranchRef: { name: string }
      pullRequests?: Connection<Pull & { body: string }>
      recent?: Connection<Progress>
      issues: Connection<Issue> & {
        pageInfo: { hasNextPage: boolean; endCursor: string | null }
      }
    }
  }
}

export function github(after: string | null, children = false): Page {
  const args = [
    'api',
    'graphql',
    '-F',
    'owner={owner}',
    '-F',
    'name={repo}',
    '-F',
    `first=${after === null}`,
    '-F',
    `children=${children}`,
    '-f',
    `query=${query}`,
  ]
  if (after) args.push('-f', `after=${after}`)
  return JSON.parse(
    execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }),
  )
}

function incompletePull(pr: Pull) {
  return (
    !Number.isInteger(pr.number) ||
    !pr.repository.nameWithOwner ||
    !pr.baseRefName ||
    pr.state !== 'OPEN' ||
    typeof pr.isCrossRepository !== 'boolean' ||
    (pr.headRef !== null && !pr.headRef?.name)
  )
}

export function read(next: (cursor: string | null) => Page | undefined) {
  const issues = new Map<number, Issue>()
  let pulls: (Pull & { body: string })[] = []
  let recent: Connection<Progress> | undefined
  const seen = new Set<string>()
  let cursor: string | null = null
  let base: string | undefined
  let name: string | undefined
  let count: number | undefined
  do {
    const page = next(cursor)
    if (!page) throw Error('Incomplete issue pages')
    if (page.errors) throw Error('GitHub returned partial data')
    const repo = page.data.repository
    const { nodes, totalCount, pageInfo } = repo.issues
    count ??= totalCount
    base ??= repo.defaultBranchRef.name
    name ??= repo.nameWithOwner
    if (
      !name ||
      name !== repo.nameWithOwner ||
      !base ||
      base !== repo.defaultBranchRef.name ||
      count !== totalCount ||
      typeof pageInfo.hasNextPage !== 'boolean'
    )
      throw Error('Incomplete or inconsistent issue pages')
    if (!cursor) {
      recent = repo.recent
      const list = repo.pullRequests
      if (
        !list ||
        !Array.isArray(list.nodes) ||
        list.nodes.length !== list.totalCount ||
        new Set(list.nodes.map((p) => p.number)).size !== list.totalCount ||
        list.nodes.some(
          (p) =>
            incompletePull(p) ||
            p.repository.nameWithOwner !== name ||
            typeof p.body !== 'string',
        )
      )
        throw Error('Incomplete or repeated open PRs')
      pulls = list.nodes
    }
    for (const issue of nodes) {
      if (issues.has(issue.number))
        throw Error(`Repeated issue #${issue.number}`)
      for (const field of [
        'labels',
        'blockedBy',
        'closedByPullRequestsReferences',
      ] as const) {
        const list = issue[field]
        if (!Array.isArray(list.nodes) || list.nodes.length !== list.totalCount)
          throw Error(`Incomplete ${field} for #${issue.number}`)
      }
      if (
        issue.labels.nodes.some(
          (label) => typeof label?.name !== 'string' || !label.name,
        )
      )
        throw Error(`Incomplete label for #${issue.number}`)
      if (issue.closedByPullRequestsReferences.nodes.some(incompletePull))
        throw Error(`Incomplete closing PR for #${issue.number}`)
      if (
        !Number.isInteger(issue.number) ||
        !Number.isInteger(issue.subIssues.totalCount) ||
        !Number.isInteger(issue.assignees.totalCount) ||
        (issue.parent !== null &&
          (!issue.parent?.repository.nameWithOwner ||
            !Number.isInteger(issue.parent.number))) ||
        typeof issue.body !== 'string' ||
        !issue.title
      )
        throw Error(`Incomplete issue #${issue.number}`)
      issues.set(issue.number, { ...issue, body: markerText(issue.body) })
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null
    if (pageInfo.hasNextPage) {
      if (!cursor || seen.has(cursor))
        throw Error('Missing or repeated issue cursor')
      if (!nodes.length || issues.size >= count)
        throw Error('Inconsistent issue count')
      seen.add(cursor)
    }
  } while (cursor)
  if (issues.size !== count)
    throw Error(`Incomplete issue pages: received ${issues.size} of ${count}`)
  return { issues, base, name, pulls, recent }
}

function checkGraph(issues: Map<number, Issue>, name: string) {
  const path = new Set<number>()
  const done = new Set<number>()
  function visit(issue: Issue) {
    if (done.has(issue.number)) return
    if (path.has(issue.number))
      throw Error(
        `Cycle: ${[...path, issue.number].map((n) => `#${n}`).join(' -> ')}`,
      )
    path.add(issue.number)
    if (issue.parent?.repository.nameWithOwner === name) {
      const parent = issues.get(issue.parent.number)
      if (parent) visit(parent)
    }
    for (const b of issue.blockedBy.nodes) {
      if (
        !['OPEN', 'CLOSED'].includes(b.state) ||
        !b.repository.nameWithOwner ||
        !Number.isInteger(b.number)
      )
        throw Error(`Incomplete blocker for #${issue.number}`)
      if (b.repository.nameWithOwner !== name) continue
      const dependency = issues.get(b.number)
      if ((b.state === 'OPEN') !== Boolean(dependency))
        throw Error(`Inconsistent blocker #${b.number} for #${issue.number}`)
      if (dependency) visit(dependency)
    }
    path.delete(issue.number)
    done.add(issue.number)
  }
  for (const issue of issues.values()) visit(issue)
}

const triageLabels = new Set([
  'ready-for-agent',
  'ready-for-human',
  'needs-info',
  'needs-triage',
  'wontfix',
])

function triage(issue: Issue) {
  return issue.labels.nodes
    .map((label) => label.name)
    .filter((name) => triageLabels.has(name))
}

function markerText(body: string) {
  return body.replace(/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?/gm, '')
}

export function openDecision(issue: Issue) {
  return /^(?:#+[ \t]+(?:Decisions to settle|Open decisions|Outstanding decisions)\s*$|(?:\[ \][ \t]+)?Decision:)/im.test(
    issue.body,
  )
}

function openBlockers(issue: Issue) {
  return issue.blockedBy.nodes.filter((b) => b.state === 'OPEN')
}

export function templateReferences(body: string, name: string) {
  let section = ''
  let noBlockers = false
  const parents = new Set<string>()
  const blockers = new Set<string>()
  for (const line of body.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+)/.exec(line)
    if (heading) {
      section = heading[1]?.trim().toLowerCase() ?? ''
      continue
    }
    const prefix = /^(?:(Part of)\b|Blocked by:)\s*/i.exec(line)
    let kind = section
    if (prefix) kind = prefix[1] ? 'parent' : 'blocked by'
    if (kind !== 'parent' && kind !== 'blocked by') continue
    const list = line.slice(prefix?.[0].length ?? 0)
    if (
      kind === 'blocked by' &&
      /^none(?: \(can start immediately\))?\.?$/i.test(list.trim())
    )
      noBlockers = true
    for (const item of list.split(',')) {
      const match =
        /^\[?(?:([\w.-]+\/[\w.-]+)#|#|GH-|https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)(\d+)\b/i.exec(
          item.trim(),
        )
      if (!match) break
      const repo = match[1] ?? match[2] ?? name
      const ref = `${repo.toLowerCase() === name.toLowerCase() ? '' : repo}#${match[3]}`
      if (kind === 'parent') parents.add(ref)
      else blockers.add(ref)
      if (match[0].length !== item.trim().length) break
    }
  }
  return { parents, blockers, noBlockers }
}

export function* stackedClaims(body: string, name: string) {
  const closing =
    /^(?:and )?(?:this (?:PR |pull request |change )?)?(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?[ \t]+(?:(?:([\w.-]+\/[\w.-]+))?#|GH-|https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)(\d+)\b/i
  for (const sentence of markerText(body).split(/[\r\n]|[.!?](?=\s)/)) {
    // A comma can continue a declaration list, but cannot start one in prose.
    for (const item of sentence.split(/[,;]/)) {
      const text = item.trim()
      const match = closing.exec(text)
      if (!match) break
      const [, shortRepo, urlRepo, number] = match
      const repo = shortRepo ?? urlRepo
      if (!repo || repo.toLowerCase() === name.toLowerCase())
        yield Number(number)
      if (match[0].length !== text.length) break
    }
  }
}

export function report({
  issues,
  base: defaultBase,
  name,
  pulls,
}: ReturnType<typeof read>) {
  checkGraph(issues, name)
  const reference = (r: Reference) =>
    `${r.repository.nameWithOwner === name ? '' : r.repository.nameWithOwner}#${r.number}`
  const claimsByIssue = new Map<number, Pull[]>()
  const fallbackParents = new Map<number, string>()
  const fallbackBlockers = new Map<number, string[]>()
  const fallbackChildren = new Map<number, number>()
  for (const issue of issues.values()) {
    claimsByIssue.set(issue.number, [
      ...issue.closedByPullRequestsReferences.nodes,
    ])
    const template = templateReferences(issue.body, name)
    fallbackBlockers.set(
      issue.number,
      [...template.blockers].filter(
        (id) => !issue.blockedBy.nodes.some((b) => reference(b) === id),
      ),
    )
    if (!issue.parent && template.parents.size) {
      fallbackParents.set(issue.number, [...template.parents].join(', '))
      for (const parent of template.parents) {
        if (parent.startsWith('#'))
          fallbackChildren.set(Number(parent.slice(1)), issue.number)
      }
    }
  }
  // Why: GitHub ignores closing keywords when the PR targets a prerequisite branch.
  for (const pr of pulls) {
    if (pr.baseRefName === defaultBase) continue
    for (const number of stackedClaims(pr.body, name)) {
      const claims = claimsByIssue.get(number)
      if (claims && !claims.some((p) => reference(p) === reference(pr)))
        claims.push(pr)
    }
  }
  return Array.from(issues.values(), (issue) => {
    const blockers = openBlockers(issue)
    const labels = triage(issue)
    const claims = issue.assignees.totalCount
    const prs = claimsByIssue.get(issue.number) ?? []
    const stack = issue.body.match(/^Stack base:.*$/gim) ?? []
    let base =
      prs.length === 1
        ? prs[0]?.baseRefName
        : stack.length || prs.length
          ? null
          : defaultBase
    const result = (
      status: 'blocked' | 'ready' | 'unknown' | 'human' | 'claimed',
      reason: string,
    ) => ({
      number: issue.number,
      title: issue.title,
      status,
      reason,
      base,
      parent: issue.parent ? reference(issue.parent) : undefined,
      blockers: blockers.map(reference),
      labels,
      claims,
    })
    if (issue.subIssues.totalCount || /^Parent spec\b/im.test(issue.body))
      return result(
        'blocked',
        `parent spec (${issue.subIssues.totalCount} children)`,
      )
    if (prs.length)
      return result(
        'claimed',
        `PR claim ${prs.map((p) => `${reference(p)} into ${p.baseRefName}`).join(', ')}`,
      )
    if (claims) return result('claimed', `${claims} assigned`)
    const child = fallbackChildren.get(issue.number)
    if (child) return result('unknown', `unverified parent of #${child}`)
    let source = issue
    while (true) {
      if (openDecision(source))
        return result('human', `outstanding decision on #${source.number}`)
      const roles = triage(source)
      if (roles.length !== 1)
        return result(
          'unknown',
          `missing or conflicting triage on #${source.number}`,
        )
      if (roles[0] === 'wontfix')
        return result('blocked', `wontfix on #${source.number}`)
      if (roles[0] !== 'ready-for-agent')
        return result('human', `${roles[0]} on #${source.number}`)
      const fallback = fallbackParents.get(source.number)
      if (fallback)
        return result(
          'unknown',
          `unverified parent ${fallback} on #${source.number}`,
        )
      const unverified = fallbackBlockers.get(source.number)
      if (unverified?.length)
        return result(
          'unknown',
          `unverified blockers ${unverified.join(', ')} on #${source.number}`,
        )
      if (!source.parent) break
      const parent =
        source.parent.repository.nameWithOwner === name
          ? issues.get(source.parent.number)
          : undefined
      if (!parent)
        return result(
          'unknown',
          `missing open parent ${reference(source.parent)}`,
        )
      const pending = openBlockers(parent)
      if (pending.length)
        return result(
          'blocked',
          `parent #${parent.number} waits on ${pending.map(reference).join(', ')}`,
        )
      source = parent
    }
    if (stack.length) {
      const ref = /^Stack base: #(\d+)\s*$/i.exec(stack.join('\n'))
      const target =
        ref &&
        blockers.find(
          (b) =>
            b.repository.nameWithOwner === name && b.number === Number(ref[1]),
        )
      const source = target && issues.get(target.number)
      const candidates = source && claimsByIssue.get(source.number)
      const pr = candidates?.length === 1 && candidates[0]
      if (
        !source ||
        !pr ||
        pr.repository.nameWithOwner !== name ||
        pr.isCrossRepository !== false ||
        !pr.headRef?.name
      )
        return result(
          'unknown',
          'stack base needs one open blocker with one local PR branch',
        )
      base = pr.headRef.name
      const others = blockers.filter((b) => b !== target)
      if (others.length)
        return result(
          'blocked',
          `waiting on ${others.map(reference).join(', ')}`,
        )
      return result(
        'ready',
        `stack on #${source.number} via PR #${pr.number}; merge prerequisite first`,
      )
    }
    if (blockers.length)
      return result(
        'blocked',
        `waiting on ${blockers.map(reference).join(', ')}`,
      )
    return result(
      'ready',
      'ready-for-agent, unclaimed, no open blockers or decision markers',
    )
  })
}

export function printLine(line: string) {
  console.log(line.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' '))
}

if (import.meta.main) {
  const json = process.argv.includes('--json')
  try {
    const pages: Page[] | undefined = process.argv.includes('--replay')
      ? JSON.parse(readFileSync(0, 'utf8'))
      : undefined
    if (process.argv.includes('--replay') && !Array.isArray(pages))
      throw Error('Expected an array of GitHub pages')
    const rows = report(read(pages ? () => pages.shift() : github))
    if (pages?.length) throw Error('Unexpected repeated or extra pages')
    if (json) console.log(JSON.stringify(rows))
    else
      for (const row of rows)
        printLine(
          `#${row.number} ${row.status}: ${row.reason}; base ${row.base ?? 'unknown'}${row.parent ? `; parent ${row.parent}` : ''} | ${row.title}`,
        )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (json) console.log(JSON.stringify({ status: 'unknown', reason }))
    else printLine(`unknown: ${reason}`)
    process.exitCode = 1
  }
}
