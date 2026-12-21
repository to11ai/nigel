import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { type TestContext, test } from 'node:test'
import { investigations } from './investigations.ts'

const run = {
  repository: { full_name: 'to11ai/nigel' },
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
    repository: source.repository.full_name,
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

function fixture(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const directory = mkdtempSync('.amp/in/orb-backup/investigations-')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const messages: string[][] = []
  const requests: unknown[] = []
  let number = 71
  const services = {
    directory,
    owners: new Map([['issue', 'engineering']]),
    async post(path: string, body: object) {
      requests.push([path, body])
      if (path.endsWith('/comments')) return { id: 97 }
      return { number: number++ }
    },
    async notify(thread: string, message: string, key: string) {
      messages.push([thread, message, key])
    },
  }
  return { services, messages, requests }
}

function deliver(
  services: ReturnType<typeof fixture>['services'],
  source = run,
  file = artifact(source),
) {
  return investigations({
    ...services,
    async get(path) {
      assert.equal(
        path,
        `/repos/to11ai/nigel/actions/runs/${source.id}/attempts/${source.run_attempt}`,
      )
      return source
    },
    async download(path, name) {
      assert.equal(
        path,
        `/repos/to11ai/nigel/actions/runs/${source.id}/artifacts`,
      )
      assert.equal(name, `deterministic-${source.id}-${source.run_attempt}`)
      return file
    },
  }).route(source.id, source.run_attempt)
}

test('simultaneous reporters open one GitHub issue and fresh reporters append only new evidence', async (t) => {
  const { services, messages, requests } = fixture(t)
  const later = { ...run, id: 26, head_sha: 'b'.repeat(40) }
  await Promise.all([run, run].map((source) => deliver(services, source)))
  await deliver(services, later)
  await deliver(services)
  assert.deepEqual(requests, [
    [
      '/repos/to11ai/nigel/issues',
      {
        title: 'Scheduled acceptance: issue case 1',
        body: `Run 25 attempt 1 at ${run.head_sha}`,
      },
    ],
    [
      '/repos/to11ai/nigel/issues/71/comments',
      { body: `Run 26 attempt 1 at ${later.head_sha}` },
    ],
  ])
  assert.deepEqual(messages, [
    [
      'engineering',
      'Investigate #71: Scheduled acceptance: issue case 1',
      'to11ai/nigel:investigate:71',
    ],
  ])
})

test('a forged schedule cannot override GitHub or supply evidence for another attempt', async (t) => {
  const { services, messages, requests } = fixture(t)
  const reporter = investigations({
    ...services,
    async get() {
      return run
    },
    async download() {
      throw new Error('unexpected artifact read')
    },
  })
  await reporter.route(26, 1)
  await reporter.route(25, 2)
  const file = artifact()
  for (const change of [
    { event: 'pull_request' },
    { event: 'workflow_dispatch' },
    { repository: { full_name: 'acme/api' } },
    { path: '.github/workflows/check.yml' },
    { head_branch: 'feature' },
    { status: 'queued' },
    { conclusion: 'success' },
    { head_sha: 'private-log' },
    { run_attempt: 0 },
    { id: -1 },
  ]) {
    const source = { ...run, ...change }
    await deliver(services, source)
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
      { scenarios: { ...file.report.scenarios, isolation: 'PX' } },
      { scenarios: { ...file.report.scenarios, isolation: 'private' } },
      { scenarios: { ...file.report.scenarios, extra: 'F' } },
    ].map((change) => ({ report: { ...file.report, ...change } })),
  ])
    await deliver(services, run, { ...file, ...change })
  assert.deepEqual(requests, [])
  assert.deepEqual(messages, [])
})

test('separate cases and suite failures retain their issues through routing failures', async (t) => {
  const { services, messages, requests } = fixture(t)
  const offline = {
    ...services,
    async notify() {
      throw new Error('private transport error')
    },
  }
  const file = artifact()
  file.report.scenarios.issue = 'FF'
  file.report.scenarios.questions = 'F'
  const cases = await deliver(offline, run, file)
  const later = { ...run, run_attempt: 2 }
  const suite = artifact(later)
  suite.report.scenarios.issue = '??'
  const setup = await deliver(offline, later, suite)
  assert.deepEqual(
    [...cases, ...setup].map((i) => [i.title, i.notification]),
    [
      ['Scheduled acceptance: issue case 1', 'failed'],
      ['Scheduled acceptance: issue case 2', 'failed'],
      ['Scheduled acceptance: questions case 1', 'missing owner'],
      ['Scheduled acceptance: suite', 'missing owner'],
    ],
  )
  services.owners.set('questions', 'support')
  await deliver(services, run, file)
  assert.deepEqual(
    messages.map(([thread, message]) => `${thread}: ${message}`),
    [
      'engineering: Investigate #71: Scheduled acceptance: issue case 1',
      'engineering: Investigate #72: Scheduled acceptance: issue case 2',
      'support: Investigate #73: Scheduled acceptance: questions case 1',
    ],
  )
  assert.equal(requests.length, 4)
})

test('an incomplete comment receipt cannot confirm evidence or cause a second post', async (t) => {
  const { services, requests } = fixture(t)
  await deliver(services)
  const retry = { ...run, run_attempt: 2 }
  await assert.rejects(
    deliver(
      {
        ...services,
        async post() {
          return { number: 71 }
        },
      },
      retry,
    ),
    /unconfirmed/,
  )
  await assert.rejects(deliver(services, retry), /unconfirmed/)
  assert.equal(requests.length, 1)
})

test('a lost GitHub response blocks another create even after restart', async (t) => {
  const { services, messages, requests } = fixture(t)
  const lost = {
    ...services,
    async post() {
      throw new Error('private')
    },
  }
  await assert.rejects(deliver(lost), /unconfirmed/)
  await assert.rejects(deliver(services), /unconfirmed/)
  assert.deepEqual(requests, [])
  assert.deepEqual(messages, [])
})
