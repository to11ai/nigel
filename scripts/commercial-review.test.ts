import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { connection, page, revision } from './fixtures/proposal.ts'

const { base, head } = revision
const repo = 'to11ai/nigel'
const root = `https://github.com/${repo}`
const run = `${root}/actions/runs/42`

function queue(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/commercial-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const jobs = ['ordinary', 'selection', 'crash', 'check'].map((name, i) => ({
    name,
    id: `job${i}`,
    conclusion: 'SUCCESS',
    url: `${run}/job/${i + 1}`,
  }))
  const suite = {
    id: 'suite',
    app: { databaseId: 15368 },
    workflowRun: {
      url: run,
      event: 'pull_request',
      runAttempt: 1,
      workflow: {
        databaseId: 442786182,
        url: `${root}/actions/workflows/check.yml`,
      },
    },
    checkRuns: connection(...jobs),
  }
  const target = {
    oid: head,
    checkSuites: connection(suite),
    statusCheckRollup: {
      contexts: connection(
        ...jobs.map((job) => ({
          ...job,
          status: 'COMPLETED',
          isRequired: true,
          checkSuite: suite,
        })),
      ),
    },
  }
  const snapshot = page({
    url: `${root}/pull/7`,
    createdAt: '2026-12-12T23:59:00Z',
    headRepository: { nameWithOwner: repo },
    headRef: { target },
  })
  snapshot.data.repository.nameWithOwner = repo
  // GitHub gives the pull request's present head and base, even on older runs.
  const binding = { number: 7, head: { sha: head }, base: { sha: base } }
  const ci = {
    path: '.github/workflows/check.yml',
    event: 'pull_request',
    created_at: '2026-12-13T00:01:30Z',
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    pull_requests: [binding],
    id: 42,
    run_attempt: 1,
    workflow_id: 442786182,
  }
  const checks = ['Greptile Review', 'Greptile Security', 'Cursor Bugbot'].map(
    (name, index) => ({
      name,
      node_id: `attempt-${index}`,
      started_at: '2026-12-13T00:02:00Z',
      completed_at: '2026-12-13T00:03:00Z',
      app: { id: name === 'Cursor Bugbot' ? 1210556 : 867647 },
      head_sha: head,
      pull_requests: [binding],
      status: 'completed',
      conclusion: 'success',
    }),
  )
  const comments = ['greptile_summary', 'greptile_security_summary:0'].map(
    (marker) => ({
      user: { id: 165735046, type: 'Bot' },
      updated_at: '2026-12-13T00:02:30Z',
      body: `<!-- ${marker} -->\n\n<h2>Confidence Score: 5/5<a href="...">\n<sub>Reviews (1) · Last reviewed commit: ["example"](${root}/commit/${head}) · [Reviewed by Greptile](...)`,
    }),
  )
  const data = {
    snapshot,
    ci,
    checks,
    comments,
    events: [{ event: 'labeled', created_at: '2026-12-13T00:09:00Z' }],
    late: [] as unknown[],
    lost: false,
    race: 0,
    moved: 0,
    frozen: head,
  }
  const [summary] = comments
  const bugbot = checks.at(-1)
  assert.ok(summary && bugbot)
  writeFileSync(
    `${dir}/gh`,
    `#!/usr/bin/env node
import fs from 'node:fs'
const data=JSON.parse(fs.readFileSync(import.meta.dirname+'/data'))
const args=process.argv.slice(2), path=args.find(x=>x.startsWith('repos/'))
function call(kind) {
  const file=import.meta.dirname+'/seen-'+kind
  fs.appendFileSync(file,'x')
  return fs.readFileSync(file,'utf8').length
}
if(args.includes('POST')) {
  if(path!=='repos/to11ai/nigel/issues/7/comments') process.exit(2)
  const field=args.find(x=>x.startsWith('body='))
  fs.appendFileSync(import.meta.dirname+'/writes',field+'\\n')
  if(data.lost) process.exit(1)
  console.log(JSON.stringify({user:{id:123},id:891,body:field.slice(5)}))
  process.exit(0)
}
if(args[1]==='graphql') {
  const history=data.snapshot.data.repository.pullRequest.headRef.target.checkSuites
  const n=call('page')
  if(n===data.moved) data.snapshot.data.repository.pullRequest.headRefOid='e'.repeat(40)
  if(n===data.race) data.checks.push({name:'Cursor Bugbot',app:{id:1210556},node_id:'new',conclusion:null})
  for (const check of data.checks) {
    const job={id:check.node_id,name:check.name,conclusion:check.conclusion?.toUpperCase()??null,url:'https://github.com/to11ai/nigel/runs/1'}
    history.nodes.push({id:'suite-'+job.id,app:{databaseId:check.app.id},workflowRun:null,checkRuns:{nodes:[job],totalCount:1}})
    history.totalCount++
  }
}
const value = args[1]==='graphql'?data.snapshot:
  args.includes('user')?{id:123,type:'User'}:
  path==='repos/to11ai/nigel/actions/runs/42'?data.ci:
  path?.includes('/check-runs?')?{total_count:data.checks.length,check_runs:data.checks}:
  path?.includes('/issues/7/timeline?')?[data.events]:
  path?.includes('/issues/7/comments?')?[data.comments,call('comments')>1?data.late:[]]:null
if (!value) process.exit(2)
console.log(JSON.stringify(value))`,
    { mode: 0o700 },
  )
  writeFileSync(`${dir}/writes`, '')
  const env: Record<string, string> = {}
  function inspect(...args: string[]) {
    for (const file of readdirSync(dir))
      if (file.startsWith('seen-')) rmSync(`${dir}/${file}`)
    writeFileSync(`${dir}/data`, JSON.stringify(data))
    const result = spawnSync(
      process.execPath,
      ['scripts/commercial-review.ts', '7', base, head, ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          NIGEL_REVIEW_QUEUE: dir,
          NIGEL_REVIEW_REQUESTER: '123',
          NIGEL_REVIEW_FROZEN_HEAD: data.frozen,
          ...env,
        },
      },
    )
    assert.ok(result.stdout, result.stderr)
    return { code: result.status, ...JSON.parse(result.stdout) }
  }
  return {
    snapshot,
    checks,
    comments,
    ci,
    suite,
    env,
    summary,
    bugbot,
    data,
    dir,
    inspect,
    writes: () => readFileSync(`${dir}/writes`, 'utf8'),
  }
}

test('only current commercial evidence reaches inspection, never merge approval', (t) => {
  const q = queue(t)
  assert.equal(q.inspect().status, 'inspect')
  q.summary.body = q.summary.body.replace('5/5', '4/5')
  assert.equal(q.inspect().code, 1)
  q.summary.body = q.summary.body.replace('4/5', '5/5').replace(head, base)
  assert.equal(q.inspect().code, 1)
  q.summary.body = q.summary.body.replace(base, head)
  q.summary.user.id = 999
  assert.equal(q.inspect().greptile, 'hold')
  q.summary.user.id = 165735046
  const security = q.comments[1]
  assert.ok(security)
  security.body = security.body.replace(head, base)
  assert.equal(q.inspect().greptile, 'hold')
  security.body = security.body.replace(base, head)
  assert.equal(q.inspect().status, 'inspect')
  q.checks.pop()
  assert.equal(q.inspect().code, 1)
  assert.equal(q.writes(), '')
})

test('a Bugbot check from a closed PR cannot follow the same commit into a new PR', (t) => {
  const q = queue(t)
  // Why: only the new PR ran CI, so duplicate CI runs cannot mask a stale check.
  q.bugbot.started_at = '2026-12-12T23:58:59Z'
  q.bugbot.pull_requests = [
    { number: 6, head: { sha: head }, base: { sha: base } },
  ]
  assert.equal(q.inspect().bugbot, 'hold')
  q.bugbot.pull_requests = q.ci.pull_requests
  assert.equal(q.inspect().bugbot, 'hold')
  q.bugbot.started_at = '2026-12-12T23:59:00Z'
  assert.equal(q.inspect().status, 'inspect')
})

test('results from before a base change cannot pass for the new base', (t) => {
  const q = queue(t)
  const change = {
    event: 'base_ref_changed',
    created_at: '2026-12-13T00:01:45Z',
  }
  q.data.events.push(change)
  assert.equal(q.inspect().code, 1)
  q.ci.created_at = '2026-12-13T00:01:50Z'
  assert.equal(q.inspect().status, 'inspect')
  change.created_at = '2026-12-13T00:02:00Z'
  q.ci.created_at = '2026-12-13T00:02:10Z'
  assert.equal(q.inspect('--request', 'bugbot').bugbot, 'hold')
  change.event = 'automatic_base_change_succeeded'
  assert.equal(q.inspect().greptile, 'hold')
  assert.equal(q.writes(), '')
})

test('an uncertain Bugbot comment is never sent twice, even before the check appears', (t) => {
  const q = queue(t)
  q.data.lost = true
  q.checks.pop()
  assert.equal(q.inspect().bugbot, 'missing')
  assert.equal(q.writes(), '')
  assert.match(q.inspect('--request', 'bugbot').reason, /may have been sent/)
  assert.match(q.inspect('--request', 'bugbot').reason, /^Not sent: .*claim/)
  assert.equal(
    q.writes(),
    `body=cursor review\n\n<!-- nigel:bugbot:${head} -->\n`,
  )
})

test('missing Security, the wrong app and a neutral result cannot trigger another review', (t) => {
  const q = queue(t)
  q.checks.splice(1, 1)
  assert.equal(q.inspect('--request', 'greptile').greptile, 'hold')
  q.bugbot.app.id = 1
  assert.equal(q.inspect('--request', 'bugbot').bugbot, 'hold')
  q.bugbot.app.id = 1210556
  q.bugbot.conclusion = 'neutral'
  assert.equal(q.inspect('--request', 'bugbot').bugbot, 'hold')
  assert.equal(q.writes(), '')
})

test('the queue requests Greptile only for a fresh nomination after verified CI', (t) => {
  const q = queue(t)
  q.checks.splice(0, 2)
  q.comments.length = 0
  const request = () => q.inspect('--request', 'greptile')
  q.ci.status = 'in_progress'
  assert.equal(request().code, 1)
  q.ci.status = 'completed'
  q.ci.run_attempt = q.suite.workflowRun.runAttempt = 2
  assert.equal(request().code, 1)
  q.ci.run_attempt = q.suite.workflowRun.runAttempt = 1
  const repo = q.snapshot.data.repository
  repo.viewerPermission = 'READ'
  assert.equal(request().code, 1)
  repo.viewerPermission = 'ADMIN'
  repo.pullRequest.headRefOid = revision.merge
  assert.equal(request().code, 1)
  repo.pullRequest.headRefOid = head
  assert.equal(q.writes(), '')
  const sent = request()
  assert.equal(sent.comment, 891)
  assert.equal(sent.status, 'hold')
  assert.equal(
    q.writes(),
    `body=@greptileai\n\n<!-- nigel:greptile:${head} -->\n`,
  )
})

test('the queue waits for a pending request but a previous head does not consume this nomination', (t) => {
  const q = queue(t)
  q.checks.pop()
  const prior = {
    user: { id: 123, type: 'User' },
    updated_at: '2026-12-13T00:01:00Z',
    body: `cursor review\n\n<!-- nigel:bugbot:${head} -->`,
  }
  q.comments.push(prior)
  const pending = q.inspect('--request', 'bugbot')
  assert.equal(pending.bugbot, 'hold')
  assert.match(pending.reason, /^Not sent, no claim/)
  assert.equal(q.writes(), '')
  prior.body = prior.body.replace(head, revision.tree)
  assert.equal(q.inspect('--request', 'bugbot').comment, 891)
  prior.body = prior.body.replace(revision.tree, head)
  assert.match(q.inspect('--request', 'bugbot').reason, /^Not sent, claim kept/)
  assert.match(q.inspect('--request', 'greptile').reason, /^Not sent, no claim/)
  assert.equal(
    q.writes(),
    `body=cursor review\n\n<!-- nigel:bugbot:${head} -->\n`,
  )
})

test('an unfrozen head or an unresolved claim on another head prevents a send', (t) => {
  const q = queue(t)
  q.checks.pop()
  q.data.frozen = revision.merge
  assert.match(q.inspect('--request', 'bugbot').reason, /^Not sent: .*frozen/)
  assert.equal(q.writes(), '')
  q.data.frozen = head
  for (const [name, value] of [
    ['GITHUB_ACTIONS', 'true'],
    ['NIGEL_REVIEW_REQUESTER', '999'],
  ] as const) {
    q.env[name] = value
    assert.match(
      q.inspect('--request', 'bugbot').reason,
      /^Not sent: .*requester/,
    )
    delete q.env[name]
  }
  writeFileSync(
    `${q.dir}/7-bugbot`,
    `cursor review\n\n<!-- nigel:bugbot:${revision.tree} -->`,
  )
  q.inspect('--request', 'bugbot')
  assert.equal(q.writes(), '')
})

test('duplicate summaries cannot turn ambiguous evidence into a paid request', (t) => {
  const q = queue(t)
  q.checks.splice(0, 2)
  q.comments.splice(1, 1, q.summary)
  assert.equal(q.inspect('--request', 'greptile').greptile, 'hold')
  assert.equal(q.writes(), '')
})

test('a check appearing during inspection invalidates both a pass and a request', (t) => {
  const q = queue(t)
  q.data.race = 2
  assert.equal(q.inspect().status, 'hold')
  q.checks.pop()
  q.inspect('--request', 'bugbot')
  assert.equal(q.writes(), '')
})

test('a check or trigger that appears after the claim stops the send', (t) => {
  const request = (prepare: (q: ReturnType<typeof queue>) => void) => {
    const q = queue(t)
    q.checks.pop()
    prepare(q)
    const { reason } = q.inspect('--request', 'bugbot')
    return { reason, writes: q.writes() }
  }
  const kept = {
    reason: 'Not sent, claim kept: refresh the nomination',
    writes: '',
  }
  assert.deepEqual(
    request((q) => {
      q.data.race = 3
    }),
    kept,
  )
  assert.deepEqual(
    request((q) => {
      q.data.late.push({
        user: { id: 999, type: 'User' },
        updated_at: '2026-12-13T00:04:00Z',
        body: 'cursor review',
      })
    }),
    kept,
  )
  const sent = request((q) => {
    q.data.moved = 4
  })
  assert.match(sent.reason, /^Request sent, claim kept/)
  assert.match(sent.writes, /^body=cursor review/)
})

test('a fresh request needs a later attempt, even with successful checks', (t) => {
  const q = queue(t)
  const comment = {
    user: { id: 123, type: 'User' },
    updated_at: '2026-12-13T00:04:00Z',
    body: 'cursor review',
  }
  q.comments.push(comment)
  assert.equal(q.inspect().bugbot, 'hold')
  comment.body = '@greptileai'
  assert.equal(q.inspect().greptile, 'hold')
  comment.updated_at = '2026-12-13T00:01:00Z'
  assert.equal(q.inspect().status, 'inspect')
  q.summary.updated_at = '2026-12-13T00:01:59Z'
  assert.equal(q.inspect().greptile, 'hold')
})

test("the coordinator's request for an earlier head still needs a later attempt", (t) => {
  const q = queue(t)
  const comment = {
    user: { id: 123, type: 'User' },
    updated_at: '2026-12-13T00:01:00Z',
    body: `cursor review\n\n<!-- nigel:bugbot:${revision.tree} -->`,
  }
  q.comments.push(comment)
  assert.equal(q.inspect().status, 'inspect')
  comment.updated_at = '2026-12-13T00:04:00Z'
  assert.equal(q.inspect('--request', 'bugbot').bugbot, 'hold')
  assert.equal(q.writes(), '')
})

test('a trigger from any commenter holds the queue, whatever head it claims', (t) => {
  const q = queue(t)
  const trigger = {
    user: { id: 999, type: 'User' },
    updated_at: '2026-12-13T00:04:00Z',
    body: 'cursor review',
  }
  q.comments.push(trigger)
  for (const body of [
    'cursor review',
    '@cursor review',
    ' Bugbot run',
    '@bugbot run',
    'bugbot review',
    'Please @bugbot review',
    'cursor run',
    'Please @cursor run',
  ]) {
    trigger.body = body
    assert.equal(q.inspect().bugbot, 'hold', body)
  }
  const [bugbot] = q.checks.splice(2)
  assert.ok(bugbot)
  trigger.body = 'cursor run'
  assert.equal(q.inspect('--request', 'bugbot').bugbot, 'hold')
  trigger.body = '@cursor review'
  assert.match(q.inspect('--request', 'bugbot').reason, /^Not sent/)
  q.checks.push(bugbot)
  trigger.body = 'Please look again @greptileai'
  assert.equal(q.inspect().greptile, 'hold')
  q.checks.splice(0, 2)
  q.comments.splice(0, 2)
  assert.equal(q.inspect('--request', 'greptile').greptile, 'hold')
  trigger.body = `@greptileai\n\n<!-- nigel:greptile:${revision.tree} -->`
  assert.equal(q.inspect('--request', 'greptile').greptile, 'hold')
  assert.equal(q.writes(), '')
})
