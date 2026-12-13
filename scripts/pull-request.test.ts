import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { type Pull, pullRequest } from './pull-request.ts'

const input = {
  repository: 'acme/api',
  task: 'tsk_01m904g9m0fparxt416r4hcvvb',
  head: 'a'.repeat(40),
  target: 'main',
  parent: 10,
  ticket: 12,
  changesDesign: true,
  body: `## Summary
Closes #12. Part of #10.
Replay stored changes.
## Evidence
Before: Replay lost the change.
After: Replay restored the change.
## Design
Keep changes until replay.
## Merge Danger
Door: two-way
Blast Radius: replay`,
}

function github() {
  const pulls: Pull[] = []
  const calls: string[] = []
  return {
    pulls,
    calls,
    read(repository: string, branch: string) {
      calls.push('read')
      assert.equal(repository, 'acme/api')
      assert.equal(branch, `task/${input.task}`)
      return { head: input.head, pulls: structuredClone(pulls) }
    },
    create(pull: Omit<Pull, 'number' | 'state'>) {
      calls.push('create')
      if (pulls.length || pull.head !== input.head) return 'unknown' as const
      pulls.push({ ...pull, number: 7, state: 'open' })
      return 7
    },
    update(expected: Pull, body: string, summary: string) {
      calls.push('update')
      if (!isDeepStrictEqual(pulls, [expected])) return 'unknown' as const
      pulls[0] = { ...expected, body, summary }
      return expected.number
    },
  }
}

test('open the checked handoff for the task branch and return thread evidence', () => {
  const destination = github()
  assert.deepEqual(pullRequest(input, destination), {
    status: 'open',
    repository: 'acme/api',
    number: 7,
    url: 'https://github.com/acme/api/pull/7',
    head: input.head,
    target: 'main',
  })
  assert.deepEqual(destination.calls, ['read', 'create', 'read'])
  assert.ok(destination.pulls[0]?.body.includes(input.body))
})

test('reject incomplete evidence and wrong issue references before publishing', () => {
  const destination = github()
  const result = pullRequest(
    { ...input, body: '## Summary\nCloses #13.' },
    destination,
  )
  assert.equal(result.status, 'needs_decision')
  assert.match(
    result.reason ?? '',
    /Closes #12.*Part of #10.*Before.*After.*Design/,
  )
  assert.deepEqual(destination.calls, [])
})

test('reserve HTML comment openers for the factory without blocking diagram arrows', () => {
  const destination = github()
  const body = `${input.body}\n\n\`\`\`mermaid\nflowchart LR\nA --> B\n\`\`\``
  assert.equal(
    pullRequest({ ...input, body: `${body}\n<!--` }, destination).status,
    'needs_decision',
  )
  assert.deepEqual(destination.calls, [])
  assert.equal(pullRequest({ ...input, body }, destination).status, 'open')
})

test('invalid handoff numbers need a decision before any destination call', () => {
  const destination = github()
  for (const fields of [
    { parent: 0 },
    { ticket: -1 },
    {
      parent: input.ticket,
      body: input.body.replace('Part of #10', 'Part of #12'),
    },
  ]) {
    assert.equal(
      pullRequest({ ...input, ...fields }, destination).status,
      'needs_decision',
    )
  }
  assert.deepEqual(destination.calls, [])
})

function lostReply() {
  const destination = github()
  const lost = pullRequest(input, {
    ...destination,
    create(pull) {
      destination.create(pull)
      return 'unknown'
    },
  })
  assert.equal(lost.status, 'needs_decision')
  return destination
}

test('recover a lost create reply and refresh only the owned text on re-entry', () => {
  const destination = lostReply()
  const [pull] = destination.pulls
  assert.ok(pull)
  pull.body = `Alice: keep $&\r\n${pull.body}\nBob: ready`
  const recovered = pullRequest(input, destination)
  assert.equal(recovered.status, 'open')
  assert.equal(recovered.number, 7)
  const body = input.body.replace(
    'Replay stored changes.',
    () => 'Replay $& twice.',
  )
  const refreshed = pullRequest({ ...input, body }, destination)
  assert.deepEqual(refreshed, recovered)
  assert.deepEqual(destination.calls, [
    'read',
    'create',
    'read',
    'read',
    'update',
    'read',
  ])
  assert.equal(destination.pulls.length, 1)
  assert.equal(
    destination.pulls[0]?.body,
    pull.body.replace(input.body, () => body),
  )
})

test('after a lost reply, never replace a closed, ambiguous or mismatched request', () => {
  const destination = lostReply()
  const [original] = destination.pulls
  assert.ok(original)
  const cases: Pull[][] = [
    [original, { ...original, number: 8 }],
    [{ ...original, state: 'closed' }],
    [{ ...original, state: 'merged' }],
    [{ ...original, repository: 'alice/api' }],
    [{ ...original, branch: 'other' }],
    [{ ...original, head: 'b'.repeat(40) }],
    [{ ...original, target: 'release' }],
    [{ ...original, body: original.body.repeat(2) }],
    [{ ...original, body: original.body.replace('Replay', 'Alice: replay') }],
    [{ ...original, summary: '' }],
    [{ ...original, summary: null }],
  ]
  for (const pulls of cases) {
    destination.pulls.splice(0, destination.pulls.length, ...pulls)
    destination.calls.length = 0
    assert.equal(pullRequest(input, destination).status, 'needs_decision')
    assert.deepEqual(destination.calls, ['read'])
  }
})

test('a moved branch or an outstanding write cannot authorize creation', () => {
  const destination = github()
  for (const snapshot of [
    'unknown',
    { head: 'c'.repeat(40), pulls: [] },
  ] as const) {
    const result = pullRequest(input, { ...destination, read: () => snapshot })
    assert.equal(result.status, 'needs_decision')
  }
  assert.deepEqual(destination.calls, [])
})

test('an edit during refresh invalidates the write and stays on the same request', () => {
  const destination = lostReply()
  const [pull] = destination.pulls
  assert.ok(pull)
  const result = pullRequest(
    { ...input, body: `${input.body}\nNew evidence` },
    {
      ...destination,
      update(expected, body, summary) {
        pull.body += '\nAlice: wait'
        return destination.update(expected, body, summary)
      },
    },
  )
  assert.equal(result.status, 'needs_decision')
  assert.deepEqual(destination.calls, ['read', 'create', 'read', 'update'])
  assert.equal(destination.pulls[0]?.body, `${pull.summary}\nAlice: wait`)
})

test('a write acknowledgement alone cannot confirm the request', () => {
  const destination = github()
  const result = pullRequest(input, {
    ...destination,
    create(pull) {
      destination.create(pull)
      return 8
    },
  })
  assert.equal(result.status, 'needs_decision')
  assert.deepEqual(destination.calls, ['read', 'create', 'read'])
})
