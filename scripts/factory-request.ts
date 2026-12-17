import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { observe, type Page } from './eligibility.ts'
import { checklistFor } from './factory-checklist.ts'
import { decide, type Evidence } from './merge-decision.ts'
import { intactSummary, type Pull, pullRequest } from './pull-request.ts'
import { review } from './review.ts'

const {
  NIGEL_TASK_ID: task = '',
  NIGEL_STAGE: stage,
  BASE_COMMIT: base,
  HEAD_COMMIT: head,
  TREE: tree,
} = process.env
const root = process.argv[2]
if (
  !root ||
  !task ||
  !/^tsk_[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(task) ||
  !base ||
  !/^[a-f0-9]{40}$/.test(base) ||
  (stage !== 'documents' &&
    (!head || !tree || ![head, tree].every((id) => /^[a-f0-9]{40}$/.test(id))))
)
  throw Error('Missing checked revision')
const path = join(root, `${task}.json`)

type Destination = {
  handoff: Omit<Parameters<typeof pullRequest>[0], 'task' | 'target'> & {
    base: string
    tree: string
    entry: number
    round: number
    confirmed: string
    approvals: { noPlan: number; deviations: number; withoutPlan: number }
  }
  head: string
  number: number
  pulls: Pull[]
  page: Page
  evidence?: Evidence
  run: string
  attempt: string
}

function read(): Destination {
  const text = readFileSync(path, 'utf8').trim()
  const data = JSON.parse(text)
  if (JSON.stringify(data) !== text)
    throw Error('Expected compact, unambiguous destination JSON')
  return data
}

function current(handoff: Destination['handoff']) {
  return (
    handoff.base === base &&
    handoff.head === head &&
    handoff.tree === tree &&
    handoff.entry === Number(process.env.BUILD_ENTRY) &&
    handoff.round === Number(process.env.BUILD_ROUND) &&
    handoff.approvals?.noPlan === Number(process.env.NO_PLAN) &&
    handoff.approvals.deviations === Number(process.env.DEVIATIONS) &&
    handoff.approvals.withoutPlan === Number(process.env.WITHOUT_PLAN) &&
    (Number(process.env.PLAN) > 0
      ? handoff.approvals.deviations
      : handoff.approvals.withoutPlan) > 0
  )
}

function publish() {
  const { READY, NIGEL_FILES, NIGEL_FILE_CATALOGUE, BUILD_ENTRY, BUILD_ROUND } =
    process.env
  if (READY !== 'true' || !NIGEL_FILES || !NIGEL_FILE_CATALOGUE)
    throw Error('Incomplete build')
  const catalogue: { path: string; stage: string; available: boolean }[] =
    JSON.parse(readFileSync(NIGEL_FILE_CATALOGUE, 'utf8'))
  const file = catalogue.find((f) => f.path === 'findings.json')
  if (!file?.available || file.stage !== 'review_verdict')
    throw Error('Missing review verdict')
  const bytes = readFileSync(join(NIGEL_FILES, file.path))
  const batch = JSON.parse(bytes.toString('utf8'))
  const { build, findings, sources, verdict } = review(batch)
  if (
    verdict !== 'pass' ||
    findings?.length !== 0 ||
    !build ||
    !batch.checklist ||
    !['true', 'false'].includes(process.env.EVALUATE_SKILLS ?? '') ||
    !isDeepStrictEqual(
      batch.checklist,
      checklistFor(sources, 0, process.env.EVALUATE_SKILLS === 'true'),
    ) ||
    !process.env.REQUIREMENTS?.startsWith('requirements:') ||
    !isDeepStrictEqual(
      batch.current.requirements,
      process.env.REQUIREMENTS.slice('requirements:'.length).split(','),
    ) ||
    build.approval !== task ||
    build.head !== head ||
    build.base !== base ||
    build.entry !== Number(BUILD_ENTRY) ||
    build.round !== Number(BUILD_ROUND)
  )
    throw Error('Missing or stale review')
  const state = read()
  const { handoff } = state
  if (
    !current(handoff) ||
    handoff.confirmed !== createHash('sha256').update(bytes).digest('hex')
  )
    throw Error('Invalid request handoff')
  const body = `${handoff.body}\n\nChecked ${head} against ${base}. Integration tree: ${tree}.\nReviews: ${sources?.join(', ')}. No outstanding findings.`
  return {
    ...reconcile(state, body),
    base,
    tree,
    entry: handoff.entry,
    round: handoff.round,
    ticket: handoff.ticket,
    parent: handoff.parent,
  }
}

function documents() {
  const state = read()
  const { handoff } = state
  if (
    process.env.READY !== 'true' ||
    handoff.base !== base ||
    handoff.repository !== process.env.REPOSITORY ||
    handoff.parent !== Number(process.env.PARENT)
  )
    throw Error('Missing matching publication')
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' })
  const branch = `refs/heads/task/${task}`
  const tip =
    git('for-each-ref', '--format=%(objectname)', branch).trim() || handoff.base
  if (tip !== state.head || tip !== handoff.head)
    throw Error('Task branch moved')
  git('merge-base', '--is-ancestor', handoff.base, tip)
  const paths = git(
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--name-only',
    '-z',
    handoff.base,
    tip,
  )
    .split('\0')
    .filter(Boolean)
  const documents = paths.filter(
    (path) => path === 'GLOSSARY.md' || /^docs\/adr\/[^/]+\.md$/.test(path),
  )
  if (!documents.length) return { status: 'unchanged' }
  if (documents.length !== paths.length)
    throw Error('Unexpected changes alongside documents')
  return reconcile(state, handoff.body)
}

function reconcile(state: Destination, body: string) {
  const { handoff, number } = state
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !Array.isArray(state.pulls) ||
    state.pulls.some((pull) => pull.number !== number)
  )
    throw Error('Invalid request handoff')
  function write(pull: Pull) {
    if (!isDeepStrictEqual(read(), state)) return 'unknown' as const
    writeFileSync(`${path}.next`, JSON.stringify({ ...state, pulls: [pull] }), {
      flag: 'wx',
    })
    renameSync(`${path}.next`, path)
    return pull.number
  }
  const result = pullRequest(
    { ...handoff, task, target: 'main', body },
    {
      read,
      create: (pull) => write({ ...pull, number, state: 'open' }),
      update: (expected, body, summary) =>
        write({ ...expected, body, summary }),
    },
  )
  if (result.status !== 'open') throw Error(result.reason)
  return result
}

function eligibility() {
  const { REQUEST, NUMBER, TICKET, PARENT, NIGEL_RUN_ID, NIGEL_ATTEMPT } =
    process.env
  const {
    page,
    evidence,
    run,
    attempt,
    pulls,
    head: tip,
    handoff,
    number,
  } = read()
  const observed = observe(page, Number(NUMBER))
  // Why: a partial observation can lack the lists needed to verify the ticket and approval.
  if (observed.reasons.length) return decide(observed, evidence)
  const { revision, authority, reasons } = observed
  const { url } = revision
  const { nameWithOwner, pullRequest: pr } = page.data.repository
  const issues = `https://github.com/${nameWithOwner}/issues/`
  const [pull] = pulls
  if (
    !NIGEL_RUN_ID ||
    run !== NIGEL_RUN_ID ||
    !NIGEL_ATTEMPT ||
    attempt !== NIGEL_ATTEMPT ||
    number !== pr.number ||
    handoff.repository !== nameWithOwner ||
    !current(handoff) ||
    handoff.ticket !== Number(TICKET) ||
    handoff.parent !== Number(PARENT) ||
    authority !== 'denied' ||
    url !== REQUEST ||
    revision.branch !== 'main' ||
    revision.head !== head ||
    revision.base !== base ||
    revision.tree !== tree ||
    tip !== head ||
    pulls.length !== 1 ||
    pull?.state !== 'open' ||
    !intactSummary(pull, task) ||
    pull.repository !== nameWithOwner ||
    pull.number !== pr.number ||
    pull.head !== head ||
    pull.target !== revision.branch ||
    pull.branch !== `task/${task}`
  )
    reasons.push({
      status: 'unknown',
      url,
      reason: 'Unverified request, revision or factory authority',
    })
  if (
    !pr.closingIssuesReferences.nodes.some(
      (issue) =>
        issue.url === issues + TICKET && issue.parent?.url === issues + PARENT,
    )
  )
    reasons.push({ status: 'unknown', url, reason: 'Missing ticket or parent' })
  if (
    observed.reviewRequests !== 0 ||
    !pr.reviews.nodes.some(
      (r) =>
        r.state === 'APPROVED' &&
        r.author?.__typename === 'User' &&
        r.author.id &&
        r.commit?.oid === head,
    )
  )
    reasons.push({
      status: 'unknown',
      url,
      reason: 'Missing human approval of the reviewed head',
    })
  return decide(observed, evidence)
}

try {
  if (stage === 'eligibility') console.log(JSON.stringify(eligibility()))
  else if (stage === 'pull_request' || stage === 'documents') {
    // Why: all writers of the controlled destination must exclude edits during reconciliation.
    mkdirSync(`${path}.lock`)
    try {
      console.log(
        JSON.stringify(stage === 'documents' ? documents() : publish()),
      )
    } finally {
      rmdirSync(`${path}.lock`)
    }
  } else throw Error('Unknown request stage')
} catch (error) {
  console.log(
    JSON.stringify({
      status: 'needs_decision',
      reason: error instanceof Error ? error.message : 'Incomplete request',
    }),
  )
  process.exitCode = 1
}
