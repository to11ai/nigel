import assert from 'node:assert/strict'
import { test } from 'node:test'
import { investigations } from './investigations.ts'

const run = {
  repository: 'to11ai/nigel',
  path: '.github/workflows/deterministic.yml',
  event: 'schedule',
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  id: 25,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure',
}

function artifact(source = run) {
  return {
    repository: source.repository,
    runId: source.id,
    name: `deterministic-${source.id}-${source.run_attempt}`,
    report: {
      event: 'schedule',
      revision: source.head_sha,
      attempt: source.run_attempt,
      passed: false,
      scenarios: {
        issue: 'FP',
        questions: 'P',
        redirect: 'PPP',
        restart: 'PP',
        replay: 'P',
        publication: 'PP',
        cancel: 'P',
        masking: 'P',
        isolation: 'PP',
      },
      owner: 'private-thread',
      log: 'https://private.invalid/secret',
    },
  }
}

test('simultaneous deliveries open one issue and notify once, retaining distinct occurrences', async () => {
  const messages: string[][] = []
  const { route, issues } = investigations(
    new Map([['issue', 'engineering']]),
    async (thread, message) => {
      messages.push([thread, message])
    },
  )
  const later = { ...run, id: 26, head_sha: 'b'.repeat(40) }
  await Promise.all(
    [run, run, later].map((source) => route(source, artifact(source))),
  )
  assert.deepEqual(
    [...issues.values()],
    [
      {
        number: 1,
        title: 'Scheduled acceptance: issue case 1',
        evidence: [
          `Run 25 attempt 1 at ${run.head_sha}`,
          `Run 26 attempt 1 at ${later.head_sha}`,
        ],
        notification: 'sent',
      },
    ],
  )
  assert.deepEqual(messages, [
    ['engineering', 'Investigate #1: Scheduled acceptance: issue case 1'],
  ])
})

test('a forged schedule cannot override GitHub or supply evidence for another attempt', async () => {
  const messages: string[] = []
  const { route, issues } = investigations(
    new Map([['issue', 'engineering']]),
    async (_, message) => {
      messages.push(message)
    },
  )
  const file = artifact()
  for (const change of [
    { event: 'pull_request' },
    { event: 'workflow_dispatch' },
    { repository: 'acme/api' },
    { path: '.github/workflows/check.yml' },
    { head_branch: 'feature' },
    { status: 'queued' },
    { conclusion: 'success' },
    { head_sha: 'private-log' },
    { run_attempt: 0 },
    { id: -1 },
  ]) {
    const source = { ...run, ...change }
    await route(source, artifact(source))
  }
  for (const change of [
    { repository: 'acme/api' },
    { runId: 24 },
    { name: 'deterministic-25-2' },
    ...[
      { event: 'pull_request' },
      { revision: 'b'.repeat(40) },
      { attempt: 2 },
      { passed: true },
      { scenarios: { ...file.report.scenarios, isolation: 'private' } },
      { scenarios: { ...file.report.scenarios, extra: 'F' } },
    ].map((change) => ({ report: { ...file.report, ...change } })),
  ])
    await route(run, { ...file, ...change })
  assert.equal(issues.size, 0)
  assert.deepEqual(messages, [])
})

test('separate cases and suite failures retain their issues through routing failures', async () => {
  const owners = new Map([['issue', 'engineering']])
  const messages: string[] = []
  let offline = true
  const { route, issues } = investigations(owners, async (thread, message) => {
    if (offline) throw new Error('private transport error')
    messages.push(`${thread}: ${message}`)
  })
  const file = artifact()
  file.report.scenarios.issue = 'FF'
  file.report.scenarios.questions = 'F'
  await route(run, file)
  const later = { ...run, run_attempt: 2 }
  const suite = artifact(later)
  suite.report.scenarios.issue = '??'
  await route(later, suite)
  assert.deepEqual(
    [...issues.values()].map((i) => [i.title, i.notification]),
    [
      ['Scheduled acceptance: issue case 1', 'failed'],
      ['Scheduled acceptance: issue case 2', 'failed'],
      ['Scheduled acceptance: questions case 1', 'missing owner'],
      ['Scheduled acceptance: suite', 'missing owner'],
    ],
  )
  offline = false
  owners.set('questions', 'support')
  await route(run, file)
  assert.deepEqual(messages, [
    'engineering: Investigate #1: Scheduled acceptance: issue case 1',
    'engineering: Investigate #2: Scheduled acceptance: issue case 2',
    'support: Investigate #3: Scheduled acceptance: questions case 1',
  ])
  assert.deepEqual(
    [...issues.values()].map((i) => i.evidence.length),
    [1, 1, 1, 1],
  )
})
