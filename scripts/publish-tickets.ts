import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Proposal, proposal } from './handoffs.ts'

type Ref = { id: string }
type Issue = Ref & {
  number: number
  title: string
  body: string
  parent: Ref | null
  subIssues: { totalCount: number }
  blockedBy: { totalCount: number; nodes: Ref[] }
}
type Requirement = Pick<Proposal['tickets'][number], 'id' | 'blockedBy'>
type Page = Ref & {
  nameWithOwner: string
  issues: {
    nodes: Issue[]
    totalCount: number
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
  }
}

const factory = process.argv[2] === '--factory'

function github(query: string, variables: object) {
  const command = factory ? join(process.argv[3] as string, 'gh') : 'gh'
  const reply = JSON.parse(
    execFileSync(command, ['api', 'graphql', '--input', '-'], {
      input: JSON.stringify({ query, variables }),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  )
  assert(!reply.errors && reply.data, 'Incomplete GitHub reply')
  return reply.data
}

function snapshot(repository: string) {
  const [owner, name] = repository.split('/')
  const issues = new Map<number, Issue>()
  const ids = new Set<string>()
  let cursor: string | null = null
  let repositoryId: string | undefined
  let count: number | undefined
  do {
    const repo: Page = github(
      `query($owner:String!, $name:String!, $cursor:String) {
      repository(owner:$owner,name:$name) {
        id nameWithOwner
        issues(first:50,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes {
            id number title body parent { id } subIssues(first:1) { totalCount }
            blockedBy(first:100) { totalCount nodes { id } }
          }
        }
      }
    }`,
      { owner, name, cursor },
    ).repository
    const { nodes, pageInfo, totalCount } = repo.issues
    repositoryId ??= repo.id
    count ??= totalCount
    assert(
      typeof repositoryId === 'string' &&
        repositoryId &&
        repo.id === repositoryId &&
        repo.nameWithOwner.toLowerCase() === repository.toLowerCase() &&
        count === totalCount,
      'Repository changed during publication',
    )
    for (const issue of nodes) {
      assert(
        typeof issue.id === 'string' &&
          issue.id &&
          !ids.has(issue.id) &&
          Number.isSafeInteger(issue.number) &&
          issue.number > 0 &&
          !issues.has(issue.number) &&
          typeof issue.body === 'string',
        'Invalid or repeated GitHub issue',
      )
      issues.set(issue.number, issue)
      ids.add(issue.id)
    }
    assert(
      typeof pageInfo.hasNextPage === 'boolean' &&
        (!pageInfo.hasNextPage ||
          (nodes.length && pageInfo.endCursor && issues.size < totalCount)),
      'Incomplete GitHub page',
    )
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null
  } while (cursor)
  assert(issues.size === count, 'Incomplete GitHub issues')
  return { issues, repositoryId, ids }
}

function dependencyOrder({ tickets, existing }: Proposal) {
  const graph = [
    ...existing,
    ...tickets,
    { id: 'parent', blockedBy: tickets.map((t) => t.id) },
  ]
  const waiting = new Map<string, Requirement[]>()
  const remaining = new Map<string, number>()
  const ordered: Requirement[] = []
  for (const ticket of graph) {
    const needs = ticket.blockedBy
    if (!needs.length) ordered.push(ticket)
    remaining.set(ticket.id, needs.length)
    for (const need of needs) {
      const list = waiting.get(need) ?? []
      list.push(ticket)
      waiting.set(need, list)
    }
  }
  for (const ticket of ordered)
    for (const next of waiting.get(ticket.id) ?? []) {
      const left = Number(remaining.get(next.id)) - 1
      remaining.set(next.id, left)
      if (!left) ordered.push(next)
    }
  assert(ordered.length === graph.length, 'Cannot order tickets')
  return ordered
}

function factoryArguments() {
  const root = process.argv[3]
  const { NIGEL_TASK_ID: task, BASE_COMMIT, READY } = process.env
  assert(
    root &&
      root.startsWith('/') &&
      process.argv.length === 4 &&
      task &&
      /^tsk_[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(task) &&
      READY === 'true' &&
      /^[1-9]\d*$/.test(process.env.APPROVAL ?? '') &&
      BASE_COMMIT,
    'Incomplete feature approval',
  )
  const text = readFileSync(join(root, `${task}.json`), 'utf8').trim()
  const state = JSON.parse(text)
  const { handoff } = state
  assert(
    JSON.stringify(state) === text &&
      handoff.base === BASE_COMMIT &&
      typeof handoff.repository === 'string' &&
      Number.isSafeInteger(handoff.parent),
    'Invalid publication handoff',
  )
  const start =
    process.env.NIGEL_ATTEMPT === '1' && process.env.PUBLICATION === '1'
  return [
    handoff.repository as string,
    String(handoff.parent),
    join(root, `${task}.publication`),
    start ? '--start' : undefined,
  ]
}

function publicationInput() {
  const [repository, parentNumber, directory, mode, extra] = factory
    ? factoryArguments()
    : process.argv.slice(2)
  assert(
    extra === undefined && (mode === undefined || mode === '--start'),
    'Use --start only on first publication',
  )
  assert(
    repository &&
      /^[\w-]+\/[\w.-]+$/.test(repository) &&
      parentNumber &&
      /^[1-9]\d*$/.test(parentNumber) &&
      Number.isSafeInteger(Number(parentNumber)) &&
      directory,
    'Supply repository, parent number and publication directory',
  )
  const bytes = readFileSync(0)
  const split: Proposal = JSON.parse(bytes.toString('utf8'))
  const { findings } = proposal(split)
  assert(!findings.length, findings.join('; '))
  return {
    repository,
    parentNumber: Number(parentNumber),
    directory,
    start: mode === '--start',
    bytes,
    split,
  }
}

function publish() {
  const { repository, parentNumber, directory, start, bytes, split } =
    publicationInput()
  const graph = dependencyOrder(split)
  const tickets = new Map(split.tickets.map((ticket) => [ticket.id, ticket]))
  const ordered = graph.flatMap(({ id }) => tickets.get(id) ?? [])
  const { issues, repositoryId, ids } = snapshot(repository)
  const parent = issues.get(parentNumber)
  assert(parent, 'Missing parent')
  const found = new Map<string, Issue>([['parent', parent]])
  for (const { id } of split.existing) {
    const issue = issues.get(Number(id.slice(1)))
    assert(
      issue && issue !== parent,
      `Missing or conflicting prerequisite ${id}`,
    )
    found.set(id, issue)
  }
  const scope = `nigel:${parent.id}:`
  const bodies = new Map(
    ordered.map(({ id, body }) => {
      assert(!body.includes('<!-- nigel:'), 'Reserved ticket marker')
      return [id, `${body}\n\n<!-- ${scope}${id} -->`]
    }),
  )
  let matchedChildren = 0
  for (const issue of issues.values()) {
    const marker = `<!-- ${scope}`
    if (!issue.body.includes(marker)) {
      assert(
        issue.parent?.id !== parent.id,
        `Unexpected child #${issue.number}`,
      )
      continue
    }
    const id = issue.body.split(marker)[1]?.split(' ')[0]
    assert(
      id &&
        bodies.get(id) === issue.body &&
        tickets.get(id)?.title === issue.title &&
        !found.has(id) &&
        issue !== parent &&
        !found.has(`#${issue.number}`),
      `Conflicting ticket #${issue.number}`,
    )
    assert(
      issue.parent === null || issue.parent.id === parent.id,
      `Wrong parent for ${id}`,
    )
    if (issue.parent) matchedChildren++
    found.set(id, issue)
  }
  // Why: the parent can also have children outside this repository.
  assert(
    parent.subIssues.totalCount === matchedChildren,
    'Unmatched native children',
  )
  const shared = new Set(split.parent.blockedBy)
  const links = [
    { id: 'parent', blockedBy: split.parent.blockedBy },
    ...graph
      .filter((item) => item.id !== 'parent')
      .map(({ id, blockedBy }) => ({
        id,
        blockedBy: id.startsWith('#')
          ? blockedBy
          : blockedBy.filter((b) => !shared.has(b)),
      })),
  ]
  const present = new Set<string>()
  for (const { id, blockedBy } of links) {
    const issue = found.get(id)
    if (!issue) continue
    if (tickets.has(id)) {
      present.add(`create:${id}`)
      if (issue.parent) present.add(`parent:${id}`)
    }
    const { nodes, totalCount } = issue.blockedBy
    assert(nodes.length === totalCount, `Incomplete blockers for ${id}`)
    for (const node of nodes) {
      const blocker = blockedBy.find(
        (b) => node.id && found.get(b)?.id === node.id,
      )
      const key = `block:${id}:${blocker}`
      assert(blocker && !present.has(key), `Unexpected blocker for ${id}`)
      present.add(key)
    }
    if (id.startsWith('#')) {
      for (const blocker of blockedBy) {
        if (!tickets.has(blocker))
          assert(
            present.has(`block:${id}:${blocker}`),
            `Changed prerequisites for ${id}`,
          )
      }
    }
  }

  // Why: GitHub echoes clientMutationId but does not deduplicate it. A missing
  // marker after an attempted write is not proof that the write failed.
  if (start) {
    assert(
      !ordered.some(({ id }) => found.has(id)),
      'Publication already has ticket markers',
    )
    mkdirSync(directory, { mode: 0o700 })
  }
  const identity = createHash('sha256')
    .update(JSON.stringify([repositoryId, parent.id]))
    .update(bytes)
    .digest('hex')
  const recorded = new Set<string>()
  for (const file of readdirSync(directory)) {
    const record = JSON.parse(readFileSync(join(directory, file), 'utf8'))
    const issue = found.get(record.ticket)
    assert(
      record.identity === identity &&
        (record.ticket
          ? issue && issue.id === record.id && issue.number === record.number
          : present.has(record.key)),
      `Cannot confirm ${record.key}`,
    )
    recorded.add(record.key)
  }
  assert(start || recorded.has('issue:parent'), 'Missing publication record')
  function record(key: string, ticket?: string) {
    const file = createHash('sha256').update(key).digest('hex')
    const issue = ticket ? found.get(ticket) : undefined
    writeFileSync(
      join(directory, file),
      JSON.stringify({
        identity,
        key,
        ticket,
        id: issue?.id,
        number: issue?.number,
      }),
      { flag: 'wx', flush: true },
    )
  }
  for (const ticket of found.keys())
    if (!recorded.has(`issue:${ticket}`)) record(`issue:${ticket}`, ticket)
  for (const key of present) if (!recorded.has(key)) record(key)
  function write(
    key: string,
    operation: string,
    input: object,
    fields: string,
  ) {
    const clientMutationId = `${identity}:${key}`
    const type = operation.charAt(0).toUpperCase() + operation.slice(1)
    record(key)
    const result = github(
      `mutation($input:${type}Input!) { ${operation}(input:$input) { clientMutationId ${fields} } }`,
      { input: { ...input, clientMutationId } },
    )[operation]
    assert(
      result.clientMutationId === clientMutationId,
      `Wrong reply for ${key}`,
    )
    return result
  }
  for (const { id, title } of ordered) {
    if (found.has(id)) continue
    const body = bodies.get(id)
    const issue: Issue = write(
      `create:${id}`,
      'createIssue',
      { repositoryId, title, body },
      'issue { id number title body }',
    ).issue
    assert(
      typeof issue.id === 'string' &&
        issue.id &&
        !ids.has(issue.id) &&
        Number.isSafeInteger(issue.number) &&
        issue.number > 0 &&
        !issues.has(issue.number) &&
        issue.title === title &&
        issue.body === body,
      `Wrong issue for ${id}`,
    )
    found.set(id, issue)
    issues.set(issue.number, issue)
    ids.add(issue.id)
    record(`issue:${id}`, id)
  }
  function resolve(id: string) {
    const issue = found.get(id)
    assert(issue, `Missing ${id}`)
    return issue
  }
  for (const { id } of ordered) {
    if (present.has(`parent:${id}`)) continue
    const subIssueId = resolve(id).id
    const reply = write(
      `parent:${id}`,
      'addSubIssue',
      { issueId: parent.id, subIssueId },
      'issue { id } subIssue { id }',
    )
    assert(
      reply.issue.id === parent.id && reply.subIssue.id === subIssueId,
      `Wrong parent reply for ${id}`,
    )
  }
  for (const { id, blockedBy } of links)
    for (const blocker of blockedBy) {
      const key = `block:${id}:${blocker}`
      if (present.has(key)) continue
      const issueId = resolve(id).id
      const blockingIssueId = resolve(blocker).id
      const reply = write(
        key,
        'addBlockedBy',
        { issueId, blockingIssueId },
        'issue { id } blockingIssue { id }',
      )
      assert(
        reply.issue.id === issueId &&
          reply.blockingIssue.id === blockingIssueId,
        `Wrong reply for ${key}`,
      )
    }
  return {
    status: 'published',
    ...(factory && {
      repository,
      parent: parentNumber,
      approval: Number(process.env.APPROVAL),
    }),
    tickets: Object.fromEntries(
      ordered.map(({ id }) => [id, resolve(id).number]),
    ),
  }
}

try {
  console.log(JSON.stringify(publish()))
} catch (error) {
  console.log(
    JSON.stringify({
      status: 'needs_decision',
      reason:
        error instanceof assert.AssertionError
          ? error.message
          : 'Cannot confirm publication',
    }),
  )
  process.exitCode = 1
}
