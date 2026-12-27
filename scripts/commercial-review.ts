import { execFileSync } from 'node:child_process'
import { lstatSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { github, observe, type Page, printJson } from './eligibility.ts'

const repository = 'to11ai/nigel'
const root = `https://github.com/${repository}`
const [raw = '', base = '', head = '', ...options] = process.argv.slice(2)
const number = Number(raw)
const issue = `repos/${repository}/issues/${number}/comments`
const commercial = new Set([
  'Greptile Review',
  'Greptile Security',
  'Cursor Bugbot',
])

type Run = {
  head_sha: string
  status: string
  conclusion: string | null
  pull_requests: { number: number }[]
}
type Check = Run & {
  name: string
  app: { id: number }
  node_id: string
  started_at: string
  completed_at: string
}
type TimelineEvent = { event: string; created_at: string }
type Comment = {
  user: { id: number; type: string }
  body: string
  updated_at: string
}

function api(path: string, ...flags: string[]) {
  return JSON.parse(
    execFileSync('gh', ['api', '--hostname', 'github.com', path, ...flags], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  )
}

function paged<T>(path: string): T[] {
  const pages: T[][] = api(`${path}?per_page=100`, '--paginate', '--slurp')
  if (!pages.length || !pages.every(Array.isArray))
    throw Error('Incomplete pages')
  return pages.flat()
}

// Why: a run lists the pull request's present base, so it cannot show the base it tested.
function current(run: Run, started: string, retargeted: number) {
  return (
    run.pull_requests.length === 1 &&
    run.pull_requests[0]?.number === number &&
    Date.parse(started) > retargeted &&
    run.head_sha === head &&
    run.status === 'completed' &&
    run.conclusion === 'success'
  )
}

function candidate() {
  const response = github(number, 30_000)
  if (response.status !== 0) throw Error('GitHub read failed')
  const page: Page = JSON.parse(response.stdout)
  const { revision, reasons, reviewRequests } = observe(page, number)
  const repo = page.data.repository
  const pr = repo.pullRequest
  const opened = Date.parse(pr.createdAt)
  if (
    !Number.isFinite(opened) ||
    repo.nameWithOwner !== repository ||
    pr.headRepository?.nameWithOwner !== repository ||
    revision.branch !== 'main' ||
    revision.head !== head ||
    revision.base !== base ||
    reasons.length ||
    reviewRequests !== 0
  )
    throw Error('Not a current candidate')
  const history = pr.headRef?.target?.checkSuites.nodes
  if (!history) throw Error('Missing check history')
  const suites = history.filter(
    (s) => s.workflowRun?.workflow.databaseId === 442786182,
  )
  const suite = suites?.[0]
  const workflow = suite?.workflowRun
  const run = workflow?.url.match(
    /^https:\/\/github\.com\/to11ai\/nigel\/actions\/runs\/([1-9]\d*)$/,
  )?.[1]
  if (
    suites.length !== 1 ||
    suite?.app?.databaseId !== 15368 ||
    !run ||
    workflow?.event !== 'pull_request' ||
    workflow.runAttempt !== 1 ||
    workflow.workflow.url !== `${root}/actions/workflows/check.yml`
  )
    throw Error('Unknown CI')
  for (const name of ['ordinary', 'selection', 'crash', 'check']) {
    const jobs = suite.checkRuns.nodes.filter((job) => job.name === name)
    if (jobs.length !== 1 || jobs[0]?.conclusion !== 'SUCCESS')
      throw Error('Incomplete CI')
  }
  const retargeted = Math.max(
    0,
    ...paged<TimelineEvent>(`repos/${repository}/issues/${number}/timeline`)
      .filter(({ event }) =>
        ['base_ref_changed', 'automatic_base_change_succeeded'].includes(event),
      )
      .map(({ created_at }) => Date.parse(created_at)),
  )
  const result = api(`repos/${repository}/actions/runs/${run}`)
  if (
    String(result.id) !== run ||
    result.workflow_id !== 442786182 ||
    result.run_attempt !== 1 ||
    result.event !== 'pull_request' ||
    result.path !== '.github/workflows/check.yml' ||
    !current(result, result.created_at, retargeted)
  )
    throw Error('Stale CI')
  const attempts = history
    .flatMap((s) =>
      s.checkRuns.nodes
        .filter((job) => commercial.has(job.name))
        .map((job) => [job.id, job.name, job.conclusion, s.app?.databaseId]),
    )
    .sort()
  return {
    revision,
    run,
    attempts,
    opened,
    retargeted,
    permission: repo.viewerPermission,
  }
}

function inspect(snapshot: ReturnType<typeof candidate>) {
  const {
    total_count,
    check_runs,
  }: { total_count: number; check_runs: Check[] } = api(
    `repos/${repository}/commits/${head}/check-runs?filter=all&per_page=100`,
  )
  if (!Array.isArray(check_runs) || check_runs.length !== total_count)
    throw Error('Incomplete checks')
  const attempts = check_runs
    .filter((r) => commercial.has(r.name))
    .map((r) => [
      r.node_id,
      r.name,
      r.conclusion?.toUpperCase() ?? null,
      r.app.id,
    ])
    .sort()
  if (!isDeepStrictEqual(attempts, snapshot.attempts))
    throw Error('Conflicting check history')
  const comments = paged<Comment>(issue)
  function requests(vendor: string, trigger: RegExp) {
    let last = 0
    let open = false
    for (const { user, body, updated_at } of comments) {
      // Why: vendors can accept a trigger from anyone, and GitHub can hide membership.
      if (user.type !== 'User' || !trigger.test(body)) continue
      const coordinator = String(user.id) === process.env.NIGEL_REVIEW_REQUESTER
      const marker = body.match(
        /^[^\n]+\n\n<!-- nigel:(greptile|bugbot):([a-f0-9]{40}) -->$/,
      )
      last = Math.max(last, Date.parse(updated_at))
      // Why: a request for an earlier head must not use up this nomination.
      if (!coordinator || marker?.[1] !== vendor || marker[2] === head)
        open = true
    }
    return { last, open }
  }
  function check(
    name: string,
    id: number,
    requested: ReturnType<typeof requests>,
  ) {
    const matches = check_runs.filter((r) => r.name === name)
    if (!matches.length) return requested.open ? 'hold' : 'missing'
    const [result] = matches
    return matches.length === 1 &&
      result?.app.id === id &&
      current(result, result.started_at, snapshot.retargeted) &&
      Date.parse(result.started_at) >= snapshot.opened &&
      Date.parse(result.started_at) > requested.last &&
      Date.parse(result.completed_at) >= Date.parse(result.started_at)
      ? 'complete'
      : 'hold'
  }
  function summary(marker: string, name: string) {
    const found = comments.filter(
      (c) =>
        c.user.id === 165735046 &&
        c.user.type === 'Bot' &&
        c.body.startsWith(`<!-- ${marker} -->\n`),
    )
    if (!found.length) return 'missing'
    const body = found[0]?.body
    if (found.length !== 1 || !body) return 'hold'
    const lines = body
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('<sub>Reviews (') &&
          line.includes('Last reviewed commit:'),
      )
    const commits = lines[0]?.match(
      /\]\(https:\/\/github\.com\/to11ai\/nigel\/commit\/[a-f0-9]{40}\) · \[Reviewed by Greptile/g,
    )
    if (lines.length !== 1 || commits?.length !== 1) return 'hold'
    if (!commits[0]?.includes(`/commit/${head})`)) return 'missing'
    const started = check_runs.find((r) => r.name === name)?.started_at ?? ''
    if (!(Date.parse(found[0]?.updated_at ?? '') >= Date.parse(started)))
      return 'hold'
    return marker === 'greptile_summary' &&
      !body.startsWith(
        '<!-- greptile_summary -->\n\n<h2>Confidence Score: 5/5<',
      )
      ? 'hold'
      : 'complete'
  }
  const requested = requests('greptile', /(?<!\w)@greptile(ai)?\b/i)
  const greptile = [
    check('Greptile Review', 867647, requested),
    check('Greptile Security', 867647, requested),
    summary('greptile_summary', 'Greptile Review'),
    summary('greptile_security_summary:0', 'Greptile Security'),
  ]
  return {
    greptile: greptile.every((x) => x === 'missing')
      ? 'missing'
      : greptile.every((x) => x === 'complete')
        ? 'complete'
        : 'hold',
    bugbot: check(
      'Cursor Bugbot',
      1210556,
      requests('bugbot', /(^\s*|@)(cursor|bugbot)\s+(review|run)\b/im),
    ),
  }
}

let reason = 'Invalid nomination'

function claimPath(dir: string, vendor: string) {
  return join(dir, `${number}-${vendor}`)
}

function claimStatus(vendor: string) {
  const dir = process.env.NIGEL_REVIEW_QUEUE
  try {
    if (dir && isAbsolute(dir) && statSync(dir).isDirectory())
      return lstatSync(claimPath(dir, vendor), { throwIfNoEntry: false })
        ? 'claim kept'
        : 'no claim'
  } catch {
    // Why: an unreadable queue cannot establish that the claim is absent.
  }
  return 'claim unknown'
}

function request(
  vendor: 'greptile' | 'bugbot',
  snapshot: ReturnType<typeof candidate>,
) {
  reason = 'Not sent: check the requester, queue directory and frozen head'
  const { NIGEL_REVIEW_QUEUE: dir, NIGEL_REVIEW_REQUESTER: requester } =
    process.env
  if (
    process.env.GITHUB_ACTIONS ||
    process.env.NIGEL_REVIEW_FROZEN_HEAD !== head ||
    !dir ||
    !isAbsolute(dir) ||
    !requester ||
    !['ADMIN', 'MAINTAIN'].includes(snapshot.permission)
  )
    throw Error('Not the coordinator')
  const user = api('user')
  if (
    user.type !== 'User' ||
    !Number.isSafeInteger(user.id) ||
    String(user.id) !== requester
  )
    throw Error('Unexpected requester')
  const trigger = vendor === 'greptile' ? '@greptileai' : 'cursor review'
  const body = `${trigger}\n\n<!-- nigel:${vendor}:${head} -->`
  reason = 'Not sent: cannot create the claim, reconcile any existing one'
  // Why: the comment can arrive even when the reply is lost. Keep the claim on any error.
  writeFileSync(claimPath(dir, vendor), body, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  reason = 'Not sent, claim kept: refresh the nomination'
  const fresh = inspect(snapshot)
  if (
    fresh[vendor] !== 'missing' ||
    Object.values(fresh).includes('hold') ||
    !isDeepStrictEqual(snapshot, candidate())
  )
    throw Error('Changed nomination')
  reason = 'Request may have been sent, claim kept: check GitHub, never resend'
  const sent = api(issue, '--method', 'POST', '-f', `body=${body}`)
  if (
    sent.user.id !== user.id ||
    sent.body !== body ||
    !Number.isSafeInteger(sent.id)
  )
    throw Error('Unconfirmed request')
  reason = 'Request sent, claim kept: refresh the nomination'
  candidate()
  return sent.id
}

try {
  const [flag, vendor] = options
  if (
    !/^[1-9]\d*$/.test(raw) ||
    !Number.isSafeInteger(number) ||
    (options.length &&
      (options.length !== 2 ||
        flag !== '--request' ||
        (vendor !== 'greptile' && vendor !== 'bugbot'))) ||
    ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    base === head
  )
    throw Error('Invalid nomination')
  reason = 'Check PR eligibility and the exact CI run'
  const before = candidate()
  reason = 'Cannot verify commercial checks or comments'
  const results = inspect(before)
  reason = 'Refresh the nomination'
  const after = candidate()
  if (!isDeepStrictEqual(before, after)) throw Error('Changed candidate')
  let comment: number | undefined
  if (
    (vendor === 'greptile' || vendor === 'bugbot') &&
    results[vendor] === 'missing' &&
    !Object.values(results).includes('hold')
  )
    comment = request(vendor, after)
  const complete = Object.values(results).every(
    (status) => status === 'complete',
  )
  printJson({
    number,
    base,
    head,
    ...results,
    comment,
    reason:
      vendor && !comment
        ? `Not sent, ${claimStatus(vendor)}: that review is not missing or a result is on hold`
        : undefined,
    status: complete ? 'inspect' : 'hold',
  })
  if (!complete) process.exitCode = 1
} catch {
  printJson({ status: 'hold', reason })
  process.exitCode = 1
}
