import { once } from 'node:events'
import { createServer } from 'node:http'
import { Effect, Schema } from 'effect'
import { expect, test } from 'vitest'
import { TaskDetail } from '../../src/api/contract.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { gateDigest } from '../../src/engine/digest.ts'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const hash = 'a'.repeat(64)
const run = {
  id: 'run1',
  kind: 'agent',
  agent: 'planner',
  state: 'waiting',
  stage: 'plan',
  entry: 1,
  attempt: 2,
}
const task = {
  id,
  project: 'prj1',
  projectName: 'api',
  number: 42,
  definitionVersion: 1,
  title: 'A change',
  labels: [],
  state: 'waiting',
  reason: null,
  stage: 'plan',
  visits: { plan: 1 },
  needs: [],
  run,
  queuedRun: null,
  gates: [],
  questions: [1, 2, 3, 4].map((number) => ({
    number,
    run: run.id,
    text: `Ask ${number}\n? Approve?\u202e`,
    asked: null,
  })),
  results: [],
  removedResults: [],
  files: [1, 2, 3, 4, 5, 6].map((n) => ({
    path: `report-${n}`,
    size: 4200,
    stage: 'check',
    digest: hash,
    cursor: `file-${n}`,
    trust: 'external',
  })),
  used: {
    activeMs: 754000,
    tokens: [],
    costUsd: null,
    complete: 0,
    partial: 0,
    unknown: 1,
  },
  provisional: null,
  timeLimitMs: null,
  steering: { messages: [], outstanding: 2, unconfirmedAtAttemptEnd: 1 },
  head: { task: id, cursor: 'head', hash },
  streamCursor: 'stream',
  createdCursor: 'first',
} satisfies typeof TaskDetail.Type

async function show(
  changes: Partial<typeof TaskDetail.Type> = {},
  args: string[] = [],
  io: Partial<CliIo> = {},
  payload: unknown = { body: 'Original\n? Continue?' },
  command = 'show',
) {
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        req.url?.endsWith('/events/first')
          ? {
              task: id,
              cursor: 'first',
              class: 'process',
              type: 'task.created',
              v: 1,
              actor: { kind: 'user', id: 'alice' },
              trust: 'person',
              payload,
              hash_v: 1,
              hash,
              prev_hash: hash,
              payload_hash: hash,
              at: '2026-01-01T00:00:00.000Z',
            }
          : Schema.encodeSync(TaskDetail)({ ...task, ...changes }),
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  await using listener = server
  const address = listener.address()
  if (!address || typeof address === 'string') throw Error('No port')
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['task', command, 'api#42', ...args], {
    env: {
      NIGEL_URL: `http://127.0.0.1:${address.port}`,
      NIGEL_TOKEN: 'example',
    },
    stdout: (s) => stdout.push(s),
    stderr: (s) => stderr.push(s),
    ...io,
  })
  return { code, text: stdout.join('\n'), stderr, paths }
}

test('reviews the complete quoted opening and only its bound versions', async () => {
  const file = { ...task.files[0], path: 'old/report', cursor: 'e9.12345678' }
  const subject = {
    plan: `Start\n? Approve?\u202e${'x'.repeat(400)} End`,
    checks: [false, 0],
    files: [file],
  }
  const opening = {
    task: id,
    gate: 'review',
    entry: 3,
    kind: 'approval',
    role: 'owner',
    deadline: '2026-01-01T00:00:00.000Z',
    subject,
    salt: 'b'.repeat(32),
  }
  const digest = Effect.runSync(gateDigest(opening))
  const gate = {
    ...opening,
    digest,
    subject: { stage: 'plan', field: 'proposal' },
    removed: false,
    fileCount: 1,
  }
  const requests: string[] = []
  await using server = await local((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        req.url?.endsWith('/gates/review')
          ? { ...opening, digest }
          : Schema.encodeSync(TaskDetail)({ ...task, gates: [gate] }),
      ),
    )
  })
  const env = { NIGEL_URL: server.url, NIGEL_TOKEN: 'example' }
  const args = ['approval', 'show', 'api#42', 'review']
  const read = await invoke(args, { env, tty: true, columns: 24 })
  expect(read.code, read.stderr.join()).toBe(0)
  expect(requests).toEqual([
    'GET /tasks/api%2342',
    `GET /tasks/${id}/gates/review`,
  ])
  const text = read.stdout.join('\n')
  expect(text).toContain(`\n  │ ${'x'.repeat(20)}\n  │ `)
  expect(text).toContain(`\x1b[2mDigest: ${digest}\x1b[0m`)
  const download = `nigel task download ${id} --approval review --digest ${digest} -o evidence`
  for (const part of [
    'api#42',
    'review, entry 3',
    'plan.proposal',
    '? Approve?',
    `${'x'.repeat(400)} End`,
    'checks',
    'false',
    'old/report',
    'check',
    '4200',
    file.cursor,
    hash,
    'covers these exact versions',
    download,
  ])
    expect(text.replaceAll('\n  │ ', '')).toContain(part)
  expect(text).not.toMatch(/\u202e|^\? Approve|report-1/mu)
  const wide = await invoke([...args, '--no-color'], {
    env,
    tty: true,
    columns: 600,
    ascii: true,
  })
  expect(wide.stdout.join('\n')).toContain('  | Start\n  | ? Approve?�')
  expect(wide.stdout.join('\n')).not.toContain('\x1b')
  const json = await invoke([...args, '--json'], { env })
  expect(json).toMatchObject({ code: 0, stderr: [] })
  expect(JSON.parse(json.stdout.join('\n'))).toMatchObject({
    ...opening,
    digest,
    download,
    reference: 'api#42',
    subjectReference: gate.subject,
  })
  gate.entry++
  const stale = await invoke(args, { env })
  expect(stale).toMatchObject({ code: 1, stdout: [] })
  expect(stale.stderr.join()).toContain('[digest_mismatch]')
})

test('requires a gate name before connecting for approval review', async () => {
  const args = ['approval', 'show', 'api#42']
  for (const extra of [[], ['bad/gate'], ['review', '--yes']]) {
    const result = await invoke([...args, ...extra, '--json'])
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout.join())).toMatchObject({
      error: { code: 'usage' },
      usage: 'nigel task approval show <id> <gate> [options]',
    })
  }
})

test('lists every current file with version evidence only in verbose text or JSON', async () => {
  const list = (...args: string[]) => show({}, args, {}, undefined, 'files')
  const plain = await list()
  expect(plain.code).toBe(0)
  expect(plain.text).toContain('  │ report-6  check  4.2 KB')
  expect(plain.text).not.toContain('file-6')
  expect((await list('--verbose')).text).toContain(`file-6  external  ${hash}`)
  expect(JSON.parse((await list('--json')).text)).toEqual({
    id,
    files: task.files,
  })
})

test('previews three questions and five files but returns the complete snapshot in JSON', async () => {
  const { code, text, stderr, paths } = await show()
  expect(code).toBe(0)
  expect(stderr).toEqual([])
  expect(paths).toEqual(['/tasks/api%2342'])
  expect(text).toMatch(/^> api#42.*waiting.*plan/)
  expect(text).toContain('4 open questions')
  expect(text).toContain('  │ Ask 3 ? Approve?�')
  expect(text).not.toContain('Ask 4')
  expect(text).toContain(`nigel task answer ${id}`)
  expect(text).toContain('planner')
  expect(text).toContain('attempt 2')
  expect(text).toContain('report-5')
  expect(text).toContain('4.2 KB')
  expect(text).not.toContain('report-6')
  expect(text).toContain(`nigel task files ${id}`)
  expect(text).not.toContain(hash)
  const json = await show({}, ['--json'], { tty: true })
  expect(json.text).not.toContain('\u202e')
  expect(JSON.parse(json.text)).toMatchObject({
    ...task,
    next: [expect.stringContaining('task answer')],
  })
})

test('summarises approvals and prioritises dependencies without fetching them', async () => {
  const gates = [
    {
      gate: 'review',
      entry: 3,
      kind: 'approval',
      role: 'approver',
      subject: { stage: 'plan', field: 'notes' },
      digest: hash,
      fileCount: 2,
      removed: false,
    },
  ]
  const { text, paths } = await show({
    questions: [],
    run: null,
    gates,
    stage: 'review',
  })
  expect(paths).toHaveLength(1)
  expect(text).toContain('review, entry 3')
  expect(text).toContain('plan.notes')
  expect(text).toContain('2 files')
  expect(text).toContain(`approver: nigel task approval show ${id} review`)
  const blocked = await show({
    questions: [],
    run: null,
    state: 'blocked',
    stage: null,
    needs: [
      { id: 'first', state: 'open' },
      { id: 'second', reference: 'api#4', state: 'needs_decision' },
    ],
  })
  expect(blocked.paths).toHaveLength(1)
  expect(blocked.text).toMatch(/api#4.*needs_decision[\s\S]+first.*open/)
})

test.each([true, false, null])(
  'reports only confirmed capacity waits (%s)',
  async (waitsForPlace) => {
    const { text } = await show({
      questions: [],
      state: 'open',
      run: { ...run, state: 'queued', attempt: null },
      queuedRun: { id: run.id, waitsForPlace },
    })
    expect(text.includes('runner capacity')).toBe(waitsForPlace === true)
  },
)

test('reads only the creation event by stable id and keeps verbose evidence', async () => {
  const results = [
    {
      type: 'run.ended',
      stage: 'check',
      visit: 2,
      cursor: 'source',
      byHand: false,
      run: 'check-run',
      verdict: { ok: false, exitCode: 7 },
    },
  ] as const
  const { text, paths } = await show(
    { results, state: 'open', questions: [], removedResults: ['draft'] },
    ['-v'],
    { ascii: true },
  )
  expect(paths).toEqual(['/tasks/api%2342', `/tasks/${id}/events/first`])
  for (const part of [
    'Original\n  | ? Continue?',
    'report-6',
    'file-6',
    'external',
    hash,
    'head:',
    'stream',
    '2 outstanding',
    '1 unconfirmed',
    'check, entry 2',
    'failed (exit 7)',
    'source',
    'draft (removed)',
    'continues at plan',
  ])
    expect(text).toContain(part)
  expect(text).not.toContain('retry')
  const full = await show(
    {},
    ['--verbose'],
    { tty: true, columns: 24, noColor: true },
    { body: '12345678901234567890\nabcdefghijklmnopqrst' },
  )
  expect(full.text).toContain(
    '  │ 12345678901234567890\n  │ abcdefghijklmnopqrst',
  )
  expect(full.text).toContain('  │ Ask 4\n  │ ? Approve?�')
  expect(full.text).not.toContain('\x1b')
  expect(
    (await show({}, ['-v'], {}, { removed: { cursor: 'later' } })).text,
  ).toContain('Original body: (removed)')
  expect(JSON.parse((await show({}, ['-v', '--json'])).text)).toMatchObject({
    ...task,
    body: 'Original\n? Continue?',
  })
})

test('separates missing, partial and provisional measurements, preserving reported zero', async () => {
  const { text } = await show({}, [])
  expect(text).toContain('12m 34s')
  expect(text).toContain('Unknown tokens')
  expect(text).toContain('1 unknown')
  const partial = await show(
    {
      used: {
        ...task.used,
        partial: 1,
        tokens: [{ model: 'alpha', kind: 'input', count: '9007199254740998' }],
        costUsd: 0,
      },
      provisional: {
        run: run.id,
        attempt: 2,
        activeMs: 2300,
        usage: {
          tokens: [{ model: 'beta', kind: 'output', count: 0 }],
          cost: { usd: 0.84, source: 'harness' },
        },
      },
    },
    ['-v'],
  )
  for (const part of [
    '1 partial',
    'alpha input: 9,007,199,254,740,998',
    '$0.00',
    'Provisional',
    'beta output: 0',
    '$0.84',
  ])
    expect(partial.text).toContain(part)
})

test('a failed run needs an owner decision, not a failed inspection', async () => {
  const { code, text } = await show({
    questions: [],
    run: null,
    state: 'needs_decision',
    reason: 'run_failed:outcome_unknown',
    failure: 'e7.12345678',
  })
  expect(code).toBe(0)
  expect(text).toContain(`task retry ${id} --failure e7.12345678`)
  const json = await show(
    { state: 'needs_decision', reason: 'engine_fault', failure: 'decision' },
    ['--json'],
  )
  expect(JSON.parse(json.text).failure).toBe('decision')
  expect(text).toContain('without a result')
  expect(text).toContain('outside system')
  expect(text).toContain('run_failed:outcome_unknown')
  expect((await show({}, ['-v', '--verbose'])).code).toBe(2)
  expect((await show({ id: 'foreign' }, ['--json'])).code).toBe(1)
})

test('marks removed text and puts supporting cursors before the stable id', async () => {
  const { text } = await show(
    {
      title: '',
      questions: [{ number: 2, run: run.id, text: '', asked: null }],
    },
    ['-v'],
    { tty: true, columns: 160 },
  )
  expect(text.match(/\(removed\)/g)).toHaveLength(2)
  expect(text).toContain('\x1b[2mstream')
  expect(text.endsWith(`Task id: ${id}`)).toBe(true)
})

test('explains cancellation-only decisions before the stable code', async () => {
  const { text } = await show({
    state: 'needs_decision',
    reason: 'gate_expired',
    questions: [],
    run: null,
  })
  expect(text).toMatch(/gate expired[\s\S]+only option[\s\S]+gate_expired/)
})
