import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function fakeTickets(cwd: string) {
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
const file = require('node:path').join(__dirname, 'github.json')
const db = JSON.parse(fs.readFileSync(file))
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
fs.writeFileSync(file,JSON.stringify(db))
if (calls.at(-1) === process.env.LOSE) process.exit(1)
console.log(JSON.stringify({data}))
`,
    { mode: 0o755 },
  )
  return file
}
