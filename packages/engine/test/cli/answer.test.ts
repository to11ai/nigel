import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { expect, test } from 'vitest'
import { runCli } from '../../src/cli/run.ts'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const head = { task: id, cursor: '9', hash: 'a'.repeat(64) }
const masking = { replacements: 2 }

test('numbered /skip is an answer, only task skip sends a bodyless skip', async () => {
  const requests: unknown[] = []
  await using api = await local(async (req, res) => {
    const body = await text(req)
    requests.push([req.method, req.url, body && JSON.parse(body)])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        cursor: '7',
        head,
        masking: body ? masking : undefined,
      }),
    )
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  const answer = await invoke(['answer', 'api#42', '3', '/skip'], { env })
  expect(answer.code).toBe(0)
  expect(answer.stdout.join('')).toMatch(
    /Answered question 3.*api#42.*\n.*[Mm]asked.*2/,
  )
  const skip = await invoke(['skip', id, '4', '--json'], { env })
  expect(skip.code).toBe(0)
  expect(JSON.parse(skip.stdout.join(''))).toMatchObject({
    question: 4,
    cursor: '7',
    head,
  })
  expect(requests).toEqual([
    ['POST', '/tasks/api%2342/questions/3/answer', { text: '/skip' }],
    ['POST', `/tasks/${id}/questions/4/skip`, ''],
  ])
})

test('only --body-file - consumes stdin; every source preserves literal lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'answer-'))
  const file = join(dir, 'body')
  const bodies: string[] = []
  await using api = await local(async (req, res) => {
    bodies.push(JSON.parse(await text(req)).text)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ cursor: '7', head, masking }))
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  try {
    for (const value of ['/skip', '//edit', '/later\r\n//skip\n  ']) {
      const stdin = Readable.from([Buffer.from(value)])
      await writeFile(file, value)
      for (const source of [
        [value],
        ['--body-file', file],
        ['--body-file', '-'],
      ]) {
        expect(stdin.readableDidRead).toBe(false)
        const result = await invoke(['answer', id, '7', '--json', ...source], {
          env,
          stdin,
        })
        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout.join(''))).toMatchObject({
          masking,
          question: 7,
        })
        expect(bodies.pop()).toBe(value)
      }
      expect(stdin.readableDidRead).toBe(true)
    }
    await writeFile(file, ' \n')
    for (const source of [
      [],
      ['  '],
      ['--body-file', file],
      ['--body-file', '-'],
      ['text', '--body-file', '-'],
      ['--body-file'],
      ['--body-file', '-', '--body-file', file],
    ]) {
      const result = await invoke(['answer', id, '7', ...source, '--json'], {
        env,
        stdin: Readable.from(['\n']),
      })
      expect(result.code).toBe(2)
      expect(JSON.parse(result.stdout.join('')).error.code).toBe('usage')
    }
    expect(bodies).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a late answer reports the closer and masked comment, unlike a late skip or an ended task', async () => {
  const details = {
    state: 'skipped',
    by: { kind: 'user', id: 'alice', name: 'Alice\n?\x1b' },
  }
  const committed = {
    type: 'comment.added',
    destination: 'run',
    cursor: '13',
    masking,
  }
  await using api = await local((req, res) => {
    req.resume()
    res.writeHead(409, { 'content-type': 'application/json' })
    const error = req.url?.includes('/9/')
      ? { code: 'task_ended' }
      : {
          code: 'not_open',
          details: { ...details, diagnostic: 'private-example' },
          committed: req.url?.endsWith('/answer')
            ? { ...committed, diagnostic: 'private-example' }
            : undefined,
        }
    res.end(
      JSON.stringify({
        error: { ...error, message: 'Bearer private-example' },
      }),
    )
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'private-example' }
  for (const args of [
    ['answer', id, '7', 'yes'],
    ['skip', id, '7'],
    ['answer', id, '9', 'yes'],
  ]) {
    const normal = await invoke(args, { env, ascii: true })
    const json = await invoke([...args, '--json'], { env })
    expect(normal.code).toBe(1)
    expect(json.code).toBe(1)
    expect(json.stderr).toEqual([])
    expect(JSON.stringify([normal, json])).not.toContain('private-example')
    const message = normal.stderr.join('')
    const { error } = JSON.parse(json.stdout.join(''))
    if (args[2] === '9') {
      expect(error.code).toBe('task_ended')
      expect(message).toContain('ended')
    } else {
      expect(error).toMatchObject({ code: 'not_open', details })
      expect(message).toContain('skipped')
      expect(message).toContain('  | Alice ?�')
    }
    if (args[0] === 'answer' && args[2] === '7') {
      expect(error.committed).toEqual(committed)
      expect(message).toMatch(/saved as a comment.*13.*run/i)
      expect(message).toContain('Masked possible secrets: 2')
    } else {
      expect(error.committed).toBeUndefined()
      expect(message).not.toContain('saved as a comment')
    }
  }
})

test('late replies keep unfamiliar actors in JSON only and style cursor and counts for terminals', async () => {
  const by = { kind: 'future', id: 'alice' }
  await using api = await local((req, res) => {
    req.resume()
    res.writeHead(409, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          code: 'not_open',
          message: 'Closed.',
          details: { state: 'answered', by },
          committed: {
            type: 'comment.added',
            destination: 'thread',
            cursor: '17',
            masking: { replacements: 1234 },
          },
        },
      }),
    )
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  const args = ['answer', id, '6', 'yes']
  for (const columns of [20, 120]) {
    const result = await invoke(args, { env, tty: true, columns })
    const message = result.stderr.join('')
    expect(message).toContain('unknown')
    expect(message).not.toContain('alice')
    expect(message).toContain('\x1b[2m17\x1b[0m')
    expect(message).toContain('1,234')
    expect(message).toContain('on the thread')
  }
  const json = await invoke([...args, '--json'], { env })
  expect(JSON.parse(json.stdout.join('')).error.details.by).toEqual(by)
})

test('a lost reply identifies the uncertain question without replaying the write', async () => {
  let writes = 0
  await using api = await local(async (req) => {
    await text(req)
    writes++
    req.socket.destroy()
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
  const result = await invoke(['answer', id, '11', 'yes', '--json'], { env })
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout.join(''))).toMatchObject({
    id,
    question: 11,
    error: {
      code: 'outcome_unknown',
      message: expect.stringMatching(/inspect/i),
    },
  })
  expect(writes).toBe(1)
})

test('interrupting while waiting for HTTP continue sends no answer', async () => {
  const stop = new AbortController()
  await using server = createServer()
  let bytes = 0
  server.on('checkContinue', (req) => {
    req.on('data', (chunk) => {
      bytes += chunk.length
    })
    stop.abort('SIGINT')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  const result = await invoke(['answer', id, '3', 'yes', '--json'], {
    env: {
      NIGEL_URL: `http://127.0.0.1:${address.port}`,
      NIGEL_TOKEN: 'example',
    },
    signal: stop.signal,
  })
  expect(bytes).toBe(0)
  expect(result.code).toBe(130)
  expect(JSON.parse(result.stdout.join('')).error.code).toBe('interrupted')
})

test.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)(
  'distinguishes %s before and after dispatch',
  async (reason, status) => {
    const stop = new AbortController()
    let writes = 0
    await using api = await local(async (req) => {
      await text(req)
      writes++
      stop.abort(reason)
    })
    const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' }
    const args =
      reason === 'SIGINT' ? ['answer', id, '3', 'yes'] : ['skip', id, '3']
    const before = await invoke([...args, '--json'], {
      env,
      signal: AbortSignal.abort(reason),
    })
    expect(before.code).toBe(status)
    expect(JSON.parse(before.stdout.join('')).error.code).toBe('interrupted')
    expect(writes).toBe(0)
    const after = await invoke([...args, '--json'], {
      env,
      signal: stop.signal,
    })
    expect(after.code).toBe(status)
    expect(JSON.parse(after.stdout.join(''))).toMatchObject({
      id,
      question: 3,
      error: {
        code: 'outcome_unknown',
        message: expect.stringMatching(/inspect/i),
      },
    })
    expect(writes).toBe(1)
  },
)

test.each(['task_ended', 'outcome_unknown'])(
  'a signal during reporting cannot override %s',
  async (code) => {
    const stop = new AbortController()
    await using api = await local((req, res) => {
      req.resume()
      res.writeHead(code === 'task_ended' ? 409 : 503, {
        'content-type': 'application/json',
      })
      res.end(JSON.stringify({ error: { code, message: 'No confirmation.' } }))
    })
    const status = await runCli(['task', 'skip', id, '3', '--json'], {
      env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' },
      signal: stop.signal,
      stdout: (line) => {
        expect(JSON.parse(line).error.code).toBe(code)
        stop.abort('SIGINT')
      },
      stderr: (line) => {
        throw Error(line)
      },
    })
    expect(stop.signal.aborted).toBe(true)
    expect(status).toBe(1)
  },
)

test('rejects missing, misplaced or incompatible inputs before contacting the server', async () => {
  for (const args of [
    ['--body-file', 'answer', id, '3', 'yes'],
    ['answer', id, '1e2', 'yes'],
    ['skip', id, '0'],
    ['skip', id, '3', 'yes'],
    ['skip', id, '3', '--body-file', '-'],
  ]) {
    const result = await invoke([...args, '--json'], {
      env: { NIGEL_URL: 'invalid' },
    })
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout.join('')).error.code).toBe('usage')
  }
  const help = await invoke(['answer', '--help', '--json'])
  expect(JSON.parse(help.stdout.join(''))).toMatchObject({
    exactlyOneOf: ['text', '--body-file'],
  })
})

test('reports a refusal to mask without copying the server diagnostic', async () => {
  await using api = await local((req, res) => {
    req.resume()
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          code: 'masking_unavailable',
          field: 'text',
          message: 'private-example',
        },
      }),
    )
  })
  const result = await invoke(['answer', id, '2', 'yes', '--json'], {
    env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'private-example' },
  })
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout.join('')).error).toMatchObject({
    code: 'masking_unavailable',
    field: 'text',
  })
  expect(result.stdout.join('')).not.toContain('private-example')
})
