import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

function ticket(id: string, ...blockedBy: string[]) {
  return {
    id,
    title: id,
    kind: 'implementation',
    pullRequests: 1,
    blockedBy,
    body: `## What to build\nBuild ${id}.\n## Acceptance criteria\n- [ ] Check ${id}.`,
  }
}

function destination(
  t: TestContext,
  split = {
    parent: { blockedBy: ['#9'] },
    existing: [{ id: '#9', kind: 'implementation', blockedBy: [] as string[] }],
    tickets: [ticket('ship', '#9', 'read'), ticket('read', '#9')],
  },
) {
  const cwd = mkdtempSync(join(tmpdir(), 'tickets-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const approved = JSON.stringify({
    version: 1,
    ...split,
  })
  const check = JSON.parse(
    execFileSync(process.execPath, ['scripts/handoffs.ts', '--proposal'], {
      input: approved,
      encoding: 'utf8',
    }),
  )
  assert.equal(check.structural, 'pass')
  const file = join(cwd, 'github.json')
  const issue = (number: number) => ({
    id: `i${number}`,
    number,
    title: 'existing',
    body: '',
    parent: null,
    blockedBy: { totalCount: 0, nodes: [] },
  })
  writeFileSync(
    file,
    JSON.stringify({ issues: [issue(9), issue(10)], calls: [] }),
  )
  writeFileSync(
    join(cwd, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs')
const db = JSON.parse(fs.readFileSync('github.json'))
const {query,variables} = JSON.parse(fs.readFileSync(0))
const {issues,calls} = db
const input = variables.input
let data
if (!input) {
  calls.push('read')
  const offset = Number(variables.cursor)
  const nodes = issues.slice(offset,offset+3).map(issue => ({...issue,
    subIssues:{totalCount:issues.filter(child => child.parent?.id === issue.id).length + (issue.id === 'i10' ? db.externalChildren || 0 : 0)}
  }))
  const endCursor = String(offset+nodes.length)
  data = {repository:{nameWithOwner:'acme/api',id:'repo',issues:{totalCount:issues.length,nodes,pageInfo:{hasNextPage:Number(endCursor)<issues.length,endCursor}}}}
} else {
  const issue = issues.find(i => i.id === input.issueId)
  const {clientMutationId} = input
  if (query.includes('createIssue(')) {
    const number = issues.length + 9
    const created = {id:'i'+number,number,title:input.title,body:input.body,parent:null,blockedBy:{totalCount:0,nodes:[]}}
    issues.push(created)
    calls.push('create '+input.title)
    data = {createIssue:{clientMutationId,issue:created}}
  } else if (query.includes('addSubIssue(')) {
    const subIssue = issues.find(i => i.id === input.subIssueId)
    subIssue.parent = {id:issue.id}
    calls.push('parent '+subIssue.id+' '+issue.id)
    data = {addSubIssue:{clientMutationId,issue,subIssue}}
  } else if (query.includes('addBlockedBy(')) {
    const blockingIssue = {id:input.blockingIssueId}
    issue.blockedBy.nodes.push(blockingIssue)
    issue.blockedBy.totalCount++
    calls.push('block '+issue.id+' '+blockingIssue.id)
    data = {addBlockedBy:{clientMutationId,issue,blockingIssue}}
  } else process.exit(2)
}
fs.writeFileSync('github.json',JSON.stringify(db))
if (calls.at(-1) === process.env.LOSE) process.exit(1)
console.log(JSON.stringify({data}))
`,
    { mode: 0o755 },
  )
  const directory = join(cwd, 'attempts')
  function run(lose = '', expectedStatus = lose ? 1 : 0, start = false) {
    const result = spawnSync(
      process.execPath,
      [
        resolve('scripts/publish-tickets.ts'),
        'acme/api',
        '10',
        directory,
        ...(start ? ['--start'] : []),
      ],
      {
        cwd,
        input: approved,
        encoding: 'utf8',
        env: { PATH: `${cwd}:${process.env.PATH}`, LOSE: lose },
      },
    )
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  const start = (lose = '', expectedStatus = lose ? 1 : 0) =>
    run(lose, expectedStatus, true)
  return { start, run, read, file, directory }
}

test('resume the checked split after losing an issue reply and a native link reply', (t) => {
  const { start, run, read } = destination(t)
  assert.equal(start('create read').status, 'needs_decision')
  assert.equal(read().issues.length, 3)
  assert.equal(run('parent i11 i10').status, 'needs_decision')
  assert.equal(run('block i10 i9').status, 'needs_decision')
  const expected = { status: 'published', tickets: { read: 11, ship: 12 } }
  assert.deepEqual(run(), expected)
  assert.deepEqual(run(), expected)
  assert.deepEqual(read().calls, [
    'read',
    'create read',
    'read',
    'create ship',
    'parent i11 i10',
    'read',
    'read',
    'parent i12 i10',
    'block i10 i9',
    'read',
    'read',
    'block i12 i11',
    'read',
    'read',
  ])
})

test('an existing issue can depend on a new ticket and block another', (t) => {
  const { start, run, read } = destination(t, {
    parent: { blockedBy: [] },
    existing: [{ id: '#9', kind: 'implementation', blockedBy: ['read'] }],
    tickets: [ticket('ship', '#9'), ticket('read')],
  })
  assert.equal(start('block i9 i11').status, 'needs_decision')
  assert.deepEqual(run(), {
    status: 'published',
    tickets: { read: 11, ship: 12 },
  })
  assert.deepEqual(
    read().calls.filter((call: string) => call !== 'read'),
    [
      'create read',
      'create ship',
      'parent i11 i10',
      'parent i12 i10',
      'block i9 i11',
      'block i12 i9',
    ],
  )
})

test('a lost or emptied directory cannot resume publication after an uncertain create', (t) => {
  const { start, run, read, directory, file } = destination(t)
  start('create read')
  rmSync(directory, { recursive: true })
  assert.equal(run('', 1).status, 'needs_decision')
  assert.equal(start('', 1).status, 'needs_decision')
  mkdirSync(directory)
  const db = read()
  db.issues.pop()
  writeFileSync(file, JSON.stringify(db))
  assert.equal(run('', 1).status, 'needs_decision')
  assert.deepEqual(
    read().calls.filter((call: string) => call !== 'read'),
    ['create read'],
  )
})

test('a new prerequisite on an existing blocker stops publication before creating tickets', (t) => {
  const { start, read, file } = destination(t)
  const db = read()
  db.issues[0].blockedBy = { totalCount: 1, nodes: [{ id: 'i10' }] }
  writeFileSync(file, JSON.stringify(db))
  assert.equal(start('', 1).status, 'needs_decision')
  assert.deepEqual(read().calls, ['read'])
})

test('unapproved native children inside or outside the repository stop publication', (t) => {
  const { start, read, file } = destination(t)
  const db = read()
  const child = {
    ...db.issues[0],
    id: 'i11',
    number: 11,
    parent: { id: 'i10' },
  }
  for (const state of [
    { ...db, issues: [...db.issues, child] },
    { ...db, externalChildren: 1 },
  ]) {
    writeFileSync(file, JSON.stringify(state))
    assert.equal(start('', 1).status, 'needs_decision')
    assert.deepEqual(read().calls, ['read'])
  }
})

test('stop before another write when evidence is missing, ambiguous or contradicts an earlier reply', (t) => {
  const { start, run, read, file } = destination(t)
  start('create ship')
  const original = read()
  const [, , readIssue, ship] = original.issues
  for (const changes of [
    [readIssue],
    [readIssue, ship, { ...ship, id: 'i13', number: 13 }],
    [readIssue, { ...ship, parent: { id: 'i9' } }],
    [readIssue, { ...ship, blockedBy: { nodes: [], totalCount: 1 } }],
    [readIssue, { ...ship, title: 'changed' }],
    [{ ...readIssue, id: 'i13', number: 13 }, ship],
  ]) {
    writeFileSync(
      file,
      JSON.stringify({
        ...original,
        issues: [...original.issues.slice(0, 2), ...changes],
      }),
    )
    assert.equal(run('', 1).status, 'needs_decision')
    assert.deepEqual(read().calls, [
      ...original.calls,
      ...(changes.length > 1 ? ['read', 'read'] : ['read']),
    ])
  }
})
