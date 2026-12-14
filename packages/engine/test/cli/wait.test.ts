import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { type CliIo, runCli } from '../../src/cli/run.ts'

async function invoke(args: string[], settings: Partial<CliIo> = {}) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['task', ...args], {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...settings,
  })
  return { code, stdout, stderr }
}

async function local(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  }
}

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
test('verify groups counts and dims event details only for people', async () => {
  const mismatch = {
    fits: false,
    field: 'payload_hash',
    cursor: 'cursor',
    type: 'comment.added',
  }
  let changed = false
  await using api = await local((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(changed ? mismatch : { fits: true, events: 12345 }))
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  const args = ['verify', id]
  expect((await invoke(args, { env })).stdout[0]).toContain('12,345 events')
  changed = true
  const terminal = await invoke(args, { env, tty: true, columns: 30 })
  expect(terminal.stdout[0]).toContain('\x1b[2mcursor\x1b[0m')
  expect(terminal.stdout[0]).toContain('\x1b[2mcomment.added\x1b[0m')
  const json = await invoke([...args, '--json'], { env, tty: true })
  expect(JSON.parse(json.stdout.join(''))).toEqual({ id, ...mismatch })
})

test('verify keeps an internal error code without repeating the server message', async () => {
  await using api = await local((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'internal', message: 'private' } }))
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  const result = await invoke(['verify', id, '--json'], { env })
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout.join('')).error.code).toBe('internal')
  expect(result.stdout.join('')).not.toContain('private')
})

const head = { task: id, cursor: '9', hash: 'a'.repeat(64) }
test('wait makes successive authenticated reads without a deadline and prints only the outcome', async () => {
  const requests: unknown[] = []
  await using api = await local((req, res) => {
    requests.push([req.url, req.headers.authorization])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        state: requests.length === 1 ? 'open' : 'finished',
        reason: null,
        head,
      }),
    )
  })
  const result = await invoke(['wait', 'api#42'], {
    env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example', NIGEL_DATA: '/missing' },
  })
  expect(result.code).toBe(0)
  expect(result.stdout).toEqual([expect.stringContaining('finished')])
  expect(result.stdout[0]).toContain('api#42')
  expect(result.stderr).toEqual([])
  expect(requests).toEqual([
    ['/tasks/api%2342/wait?timeout=30000', 'Bearer example'],
    [`/tasks/${id}/wait?timeout=30000`, 'Bearer example'],
  ])
})

test.each([id, 'api#42'])(
  'wait rejects another task’s outcome for %s',
  async (reference) => {
    let first = true
    await using api = await local((_req, res) => {
      const open = first && reference !== id
      first = false
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          state: open ? 'open' : 'finished',
          reason: null,
          head: open
            ? head
            : { ...head, task: 'tsk_01m904g9m0fparxt416r4hcvvc' },
        }),
      )
    })
    const result = await invoke(['wait', reference, '--json'], {
      env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' },
    })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.join('')).error.code).toBe(
      'incompatible_reply',
    )
  },
)

test.each([
  ['finished', 0, null, null],
  ['cancelled', 2, 'cancelled', null],
  ['needs_decision', 3, 'budget_time', 'limit'],
  ['waiting', 4, null, 'review'],
  ['open', 5, null, 'again'],
  ['blocked', 5, null, 'again'],
] as const)(
  'reports %s once in both formats',
  async (state, code, reason, next) => {
    const waits =
      state === 'waiting' ? { questions: [7], gates: ['review'] } : undefined
    const paths: string[] = []
    await using api = await local((req, res) => {
      paths.push(`${req.url} ${req.headers.authorization}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ state, reason, head, waits_for: waits }))
    })
    const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
    const args = ['wait', id, '--timeout', '1ms']
    const text = await invoke(args, {
      env,
      tty: true,
      ascii: true,
      noColor: true,
    })
    const json = await invoke([...args, '--json'], { env })
    for (const result of [text, json]) {
      expect(result.code).toBe(code)
      expect(result.stderr).toEqual([])
      expect(result.stdout).toHaveLength(1)
    }
    expect(
      paths.every(
        (path) => path === `/tasks/${id}/wait?timeout=1 Bearer example`,
      ),
    ).toBe(true)
    const report = JSON.parse(json.stdout.join(''))
    expect(report).toMatchObject({ state, head, reason, timedOut: code === 5 })
    expect(text.stdout[0]).toContain(state)
    if (reason) expect(text.stdout[0]).toContain(reason)
    if (next) {
      expect(report.next).toContain(next)
      expect(text.stdout[0]).toContain(report.next)
    }
    if (waits) {
      expect(report.waitsFor).toEqual(waits)
      expect(text.stdout[0]).toContain('7')
    }
  },
)

test('reads the selected data directory only without an explicit token', async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'wait-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'token'), 'example-file\n')
  const seen: string[] = []
  await using api = await local((req, res) => {
    seen.push(req.headers.authorization ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ state: 'finished', reason: null, head }))
  })
  const env = { NIGEL_URL: api.url, NIGEL_DATA: dir }
  for (const NIGEL_TOKEN of [undefined, 'example-env', '']) {
    const result = await invoke(['wait', id], { env: { ...env, NIGEL_TOKEN } })
    expect(result.code).toBe(NIGEL_TOKEN === '' ? 1 : 0)
  }
  expect(seen).toEqual(['Bearer example-file', 'Bearer example-env'])
})

test('faults give distinct safe instructions even when a server echoes credentials', async () => {
  let status = 401
  await using api = await local((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: { code: 'unauthorized', message: 'example-private' },
      }),
    )
  })
  for (const [http, url, code] of [
    [401, api.url, 'unauthorized'],
    [200, api.url, 'incompatible_reply'],
    [401, 'http://example-private@127.0.0.1:4646', 'invalid_config'],
    [401, 'http://127.0.0.1:0', 'invalid_config'],
  ] as const) {
    status = http
    for (const json of [false, true]) {
      const result = await invoke(['wait', id, ...(json ? ['--json'] : [])], {
        env: { NIGEL_URL: url, NIGEL_TOKEN: 'example-private' },
      })
      expect(result.code).toBe(1)
      expect(JSON.stringify(result)).not.toContain('example-private')
      if (json) {
        expect(JSON.parse(result.stdout.join('')).error.code).toBe(code)
        expect(result.stderr).toEqual([])
      } else {
        expect(result.stdout).toEqual([])
        expect(result.stderr[0]).toContain(`[${code}]`)
      }
    }
  }
})

test('reports an unavailable server before headers', async () => {
  await using api = await local((req) => req.socket.destroy())
  const unavailable = await invoke(['wait', id], {
    env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example-private' },
  })
  expect(unavailable.stderr[0]).toContain('[unavailable]')
})

test.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)('interrupts an outstanding wait on %s', async (signal, code) => {
  const stop = new AbortController()
  await using api = await local(() => stop.abort(signal))
  const result = await invoke(['wait', id, '--json'], {
    signal: stop.signal,
    env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' },
  })
  expect(result.code).toBe(code)
  expect(JSON.parse(result.stdout.join('')).error.code).toBe('interrupted')
  expect(result.stderr).toEqual([])
})

test('task and wait help work offline and usage never looks like cancellation', async () => {
  const group = await invoke([])
  expect(group.code).toBe(0)
  expect(group.stdout[0]).toContain('wait')
  const help = await invoke(['--json', 'wait', '-h'])
  expect(JSON.parse(help.stdout.join(''))).toMatchObject({
    command: 'nigel task wait',
    options: expect.arrayContaining([
      expect.objectContaining({ name: '--timeout', type: 'duration' }),
    ]),
  })
  expect((await invoke(['wait', '--help'])).stdout[0]).toContain('5 timeout')
  const misplaced = await invoke(['--timeout', 'wait', 'api#1', '--json'])
  expect(JSON.parse(misplaced.stdout.join('')).error.code).toBe('usage')
  for (const args of [
    [],
    ['not-a-reference'],
    ['api#0'],
    ['api#1', '--timeout'],
    ['api#1', '--timeout', '-1s'],
    ['api#1', '--timeout', '2s', '--timeout', '3s'],
    ['api#1', '--', '--json'],
    ['--bad'],
  ]) {
    const result = await invoke(['wait', '--json', ...args])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.join(''))).toMatchObject({
      error: { code: 'usage' },
      usage: expect.stringContaining('task wait'),
    })
  }
})
