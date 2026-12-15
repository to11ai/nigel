import { Schema } from 'effect'
import { expect, test } from 'vitest'
import { TaskDetail } from '../../src/api/contract.ts'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const head = { task: id, cursor: 'head', hash: 'a'.repeat(64) }
const reply = {
  cursor: 'retried',
  head,
  run: 'new-run',
  masking: { replacements: 1 },
}
const risk = 'run_failed:outcome_unknown'

async function server(
  reason = 'run_failed:setup_failed',
  stop?: AbortController,
) {
  const writes: unknown[] = []
  const task = Schema.encodeSync(TaskDetail)({
    id,
    head,
    reason,
    state: 'needs_decision',
    failure: 'decision',
    project: 'p',
    projectName: 'api',
    number: 42,
    definitionVersion: 1,
    title: 'Test',
    labels: [],
    stage: 'plan',
    visits: { plan: 1 },
    needs: [],
    run: null,
    queuedRun: null,
    gates: [],
    questions: [],
    results: [],
    removedResults: [],
    files: [],
    used: {
      activeMs: 0,
      tokens: [],
      costUsd: null,
      complete: 0,
      partial: 0,
      unknown: 1,
    },
    provisional: null,
    timeLimitMs: null,
    steering: { messages: [], outstanding: 0, unconfirmedAtAttemptEnd: 0 },
    streamCursor: 'latest',
    createdCursor: 'first',
  })
  const api = await local(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET') {
      if (!writes.length) return res.end(JSON.stringify(task))
      if (stop) return stop.abort()
      res.statusCode = 401
      return res.end(
        JSON.stringify({ error: { code: 'unauthorized', message: 'Refused' } }),
      )
    }
    let body = ''
    for await (const part of req) body += part
    writes.push([req.url, JSON.parse(body)])
    if (body.includes('disconnect')) return res.destroy()
    if (body.includes('old')) {
      res.statusCode = 409
      return res.end(
        JSON.stringify({ error: { code: 'stale_retry', message: 'Replaced' } }),
      )
    }
    res.end(
      JSON.stringify(
        reason === 'engine_fault' ? { cursor: 'armed', head } : reply,
      ),
    )
  })
  return { ...api, writes, env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'local' } }
}

test('ordinary retry sends only the inspected cursor and optional comment to the stable task', async () => {
  await using api = await server()
  const result = await invoke(
    ['retry', 'api#42', '--comment', 'again', '--json'],
    api,
  )
  expect(result.code).toBe(0)
  expect(result.stderr).toEqual([])
  expect(JSON.parse(result.stdout.join(''))).toMatchObject({
    ...reply,
    failure: 'decision',
  })
  expect(api.writes).toEqual([
    [`/tasks/${id}/retry`, { failure: 'decision', comment: 'again' }],
  ])
})

test('an unknown outcome requires explicit consent after a warning', async () => {
  await using api = await server(risk)
  for (const answer of ['', 'n', undefined]) {
    const result = await invoke(['retry', id], {
      ...api,
      tty: true,
      noColor: true,
      readLine: async () => answer,
    })
    expect(result.code).toBe(1)
    expect(result.stdout[0]).toMatch(
      /already.*Check the outside system.*duplicate/,
    )
    expect(result.stdout[1]).toContain(`Retry task ${id}? (y/N)`)
  }
  for (const args of [[], ['--json']]) {
    const result = await invoke(['retry', id, ...args], {
      ...api,
      tty: true,
      ci: true,
      readLine: async () => 'yes',
    })
    expect(result.code).toBe(2)
    expect([...result.stdout, ...result.stderr].join('')).toContain('--yes')
  }
  expect(api.writes).toEqual([])
  const answers = ['maybe', 'yes']
  const accepted = await invoke(['retry', id], {
    ...api,
    tty: true,
    readLine: async () => answers.shift(),
  })
  expect(accepted.code).toBe(0)
  expect(answers).toEqual([])
  expect(api.writes).toHaveLength(1)
})

test('yes cannot replace an explicit cursor or replay a conflict after inspection', async () => {
  await using api = await server(risk)
  for (const failure of ['previous', 'decision']) {
    const result = await invoke(
      [
        'retry',
        id,
        '--failure',
        failure,
        '--comment',
        'old',
        '--yes',
        '--json',
      ],
      api,
    )
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.join('')).error).toMatchObject({
      code: 'stale_retry',
      message: expect.stringContaining(`task show ${id}`),
    })
  }
  expect(api.writes).toEqual([
    [`/tasks/${id}/retry`, { failure: 'decision', comment: 'old' }],
  ])
})

test('an uncertain write suggests inspection and never starts a watch or resends', async () => {
  await using api = await server()
  const result = await invoke(
    ['retry', id, '--comment', 'disconnect', '-f'],
    api,
  )
  expect(result.code).toBe(1)
  expect(result.stdout).toEqual([])
  expect(result.stderr.join('')).toContain('outcome_unknown')
  expect(api.writes).toHaveLength(1)
})

test.each(['-f', '--follow'])(
  'rejects JSON with %s before connecting',
  async (flag) => {
    const result = await invoke(['retry', id, '--json', flag], {
      env: { NIGEL_URL: 'bad' },
    })
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout.join('')).error.code).toBe('usage')
  },
)

test.each([false, true])(
  'keeps the confirmed outcome when the watch stops (interrupt: %s)',
  async (interrupted) => {
    const stop = interrupted ? new AbortController() : undefined
    await using api = await server(interrupted ? 'engine_fault' : risk, stop)
    const result = await invoke(['retry', 'api#42', '-y', '--follow'], {
      ...api,
      signal: stop?.signal,
    })
    expect(result.code).toBe(interrupted ? 130 : 1)
    const text = result.stdout.join('\n')
    expect(text).toContain(`Retried ${id}`)
    expect(text).toContain(
      interrupted
        ? 'background operation again without repeating the stage'
        : 'Queued run new-run',
    )
    if (interrupted) expect(text).not.toContain('Queued run')
    else expect(text).toContain('Masked values: 1')
    const diagnostic = result.stderr.join('\n')
    expect(diagnostic).toContain(
      interrupted ? 'Stopped watching' : 'Watch failed',
    )
    expect(diagnostic).not.toMatch(/task retry|outcome_unknown/)
    expect(diagnostic).toContain(
      `nigel task tail ${id} -f --after ${interrupted ? 'armed' : 'retried'}`,
    )
    expect(api.writes).toHaveLength(1)
  },
)
