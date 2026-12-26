import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer, get, type ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { assert, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { ToolServer } from '../../src/runner/tools.ts'

const token = 'local-control'
const host = '127.0.0.1:4321'
const authorization = `Bearer ${token}`
const unused = {
  query: () => Effect.die('Unexpected query'),
  transaction: () => Effect.die('Unexpected transaction'),
}

it('checks Host and Origin before credentials on every route', async () => {
  const app = apiRoutes(4321, token, unused)
  const check = async (
    headers: Record<string, string>,
    status: number,
    code: string,
    path = '/health',
  ) => {
    const reply = await app.request(`http://${host}${path}`, { headers })
    assert.equal(reply.status, status)
    assert.isFalse(reply.headers.has('Access-Control-Allow-Origin'))
    const body = await reply.json()
    assert.isString(body.error.message)
    assert.notInclude(body.error.message, token)
    assert.deepEqual(body, { error: { code, message: body.error.message } })
  }
  await check({}, 403, 'wrong_host')
  await check({ host: 'localhost:4321', authorization }, 403, 'wrong_host')
  await check({ host, origin: 'null' }, 403, 'wrong_origin')
  await check(
    { host, origin: 'https://example.org', authorization },
    403,
    'wrong_origin',
  )
  await check({ host }, 401, 'unauthorized')
  await check({ host, authorization: token }, 401, 'unauthorized')
  await check({ host }, 401, 'unauthorized', '/mcp')
  await check({ host, authorization }, 404, 'not_found', '/mcp')
  const success = await app.request('/health', {
    headers: { host, authorization, origin: `http://${host}` },
  })
  assert.deepEqual(await success.json(), { ok: true })
})

it.effect(
  'checks the bound port on the wire and keeps MCP credentials separate',
  () =>
    Effect.gen(function* () {
      const port = yield* listenForApi(token, unused)
      const reply = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            get(
              `http://127.0.0.1:${port}/health`,
              { headers: { host: `127.0.0.1:${port + 1}` } },
              (response) => {
                let text = ''
                response.on('data', (chunk) => {
                  text += chunk
                })
                response.on('end', () => resolve(text))
              },
            ).on('error', reject)
          }),
      )
      assert.equal(JSON.parse(reply).error.code, 'wrong_host')
      const server = yield* ToolServer.http
      const mcp = yield* server.open(() => Effect.die('Unexpected tool call'))
      const denied = yield* Effect.flip(apiClient(port, mcp.token).health)
      assert.equal(denied._tag, 'ApiError')
      if (denied._tag === 'ApiError') {
        assert.equal(denied.status, 401)
        assert.equal(denied.error.code, 'unauthorized')
      }
      const response = yield* Effect.promise(() =>
        fetch(mcp.address, { headers: { authorization } }),
      )
      assert.equal(response.status, 401)
    }),
)

it.effect('reports only liveness over the loopback listener', () =>
  Effect.gen(function* () {
    const port = yield* listenForApi(token, unused)
    const reply = yield* apiClient(port, token).health
    assert.deepEqual(reply, { ok: true })
    const invalid = yield* Effect.flip(apiClient(port + 0.5, token).health)
    assert.equal(invalid._tag, 'ConnectionError')
  }),
)

it.effect('contacts the listener directly even with an environment proxy', () =>
  Effect.gen(function* () {
    const port = yield* listenForApi(token, unused)
    const script = `
      import { Effect } from 'effect'
      import { apiClient } from './src/api/client.ts'
      await Effect.runPromise(apiClient(${port}, 'local-control').health)
    `
    yield* Effect.promise((signal) =>
      promisify(execFile)(
        process.execPath,
        ['--use-env-proxy', '--input-type=module', '--eval', script],
        { signal, env: { HTTP_PROXY: 'http://127.0.0.1:1' } },
      ),
    )
  }),
)

const responder = Effect.fnUntraced(function* (
  respond: (res: ServerResponse) => void,
  beforeUpload?: (res: ServerResponse) => void,
) {
  const server = createServer((_req, res) => respond(res))
  if (beforeUpload) server.on('checkContinue', (_req, res) => beforeUpload(res))
  yield* Effect.acquireRelease(
    Effect.promise(() => once(server.listen(0, '127.0.0.1'), 'listening')),
    () =>
      Effect.sync(() => {
        server.close()
        server.closeAllConnections()
      }),
  )
  const address = server.address()
  if (!address || typeof address === 'string')
    return yield* Effect.die('Expected a TCP listener')
  return apiClient(address.port, token)
})

it.effect(
  'treats a manual result receipt without its run as an uncertain write',
  () =>
    Effect.gen(function* () {
      const client = yield* responder((res) => {
        res.req.resume()
        res.req.once('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              cursor: 'first',
              head: { task: 'task', cursor: 'last', hash: 'a'.repeat(64) },
            }),
          )
        })
      })
      const error = yield* Effect.flip(
        client.handInResult('task', {
          stage: 'plan',
          result: { plan: 'Go' },
          comment: 'Checked',
        }),
      )
      assert.equal(error._tag, 'OutcomeUnknownError')
    }),
)

it.effect('never repeats an answer on a dropped or unusable reply', () =>
  Effect.gen(function* () {
    for (const status of [0, 200, 409]) {
      let requests = 0
      const client = yield* responder((res) => {
        requests++
        if (!status) return res.destroy()
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              code: 'not_open',
              message: 'Closed',
              details: { state: 'answered' },
            },
          }),
        )
      })
      const error = yield* Effect.flip(
        client.answer('task', 1, { text: 'Yes' }),
      )
      assert.equal(error._tag, 'OutcomeUnknownError')
      assert.equal(requests, 1)
    }
  }),
)

it.effect(
  'distinguishes an early refusal and a disconnect before upload from a lost write',
  () =>
    Effect.gen(function* () {
      let calls = 0
      const client = yield* responder(
        (res) => res.destroy(),
        (res) => {
          calls++
          if (calls === 2) return res.destroy()
          if (calls === 3) res.setHeader('Content-Length', '100')
          res.writeHead(503, { 'Content-Type': 'application/json' })
          if (calls === 3) return res.end('{')
          if (calls === 4) return res.end('{}')
          res.end(
            JSON.stringify({
              error: { code: 'capacity_exceeded', message: 'Busy.' },
            }),
          )
        },
      )
      const apply = client.apply({
        files: { 'tests/large.yaml': 'a'.repeat(8 * 1024 * 1024) },
      })
      const refused = yield* Effect.flip(apply)
      assert.equal(refused._tag, 'ApiError')
      if (refused._tag === 'ApiError')
        assert.equal(refused.error.code, 'capacity_exceeded')
      assert.equal((yield* Effect.flip(apply))._tag, 'ConnectionError')
      assert.equal((yield* Effect.flip(apply))._tag, 'ProtocolError')
      assert.equal((yield* Effect.flip(apply))._tag, 'ProtocolError')
      assert.equal(calls, 4)
    }),
)

it.effect(
  'reports a possible commit if the connection drops during upload',
  () =>
    Effect.gen(function* () {
      const client = yield* responder((res) => {
        res.req.once('data', () => res.destroy())
      })
      const error = yield* Effect.flip(
        client.apply({
          files: { 'tests/large.yaml': 'a'.repeat(8 * 1024 * 1024) },
        }),
      )
      assert.equal(error._tag, 'OutcomeUnknownError')
    }),
)

it.effect(
  'never repeats a write after a lost, malformed or uncertain reply',
  () =>
    Effect.gen(function* () {
      let calls = 0
      const client = yield* responder((res) => {
        calls++
        if (calls === 1) {
          res.req.once('end', () => res.destroy())
          res.req.resume()
          return
        }
        res.setHeader('Content-Type', 'application/json')
        if (calls === 2) return res.end('{"version":1}')
        res.statusCode = 503
        res.end(
          JSON.stringify({
            error: {
              code: calls === 3 ? 'outcome_unknown' : 'unavailable',
              message: 'Unavailable.',
            },
          }),
        )
      })
      const apply = client.apply({ files: {} })
      for (const tag of [
        'OutcomeUnknownError',
        'OutcomeUnknownError',
        'OutcomeUnknownError',
        'ApiError',
      ]) {
        assert.equal((yield* Effect.flip(apply))._tag, tag)
      }
      assert.equal(calls, 4)
      assert.equal(
        (yield* Effect.flip(apiClient(-1, token).apply({ files: {} })))._tag,
        'ConnectionError',
      )
    }),
)

it.effect(
  'passes opaque cursors back unchanged and rejects unrelated evidence',
  () =>
    Effect.gen(function* () {
      const cursor = 'new +&/#?%'
      const event = {
        task: 'tsk_01m8xj3jm0ebsacsd61g9d528r',
        cursor,
        class: 'process',
        type: 'comment.added',
        v: 1,
        actor: { kind: 'future', id: 'alice' },
        trust: 'person',
        payload: { user_key: 'text' },
        hash_v: 1,
        hash: '0'.repeat(64),
        prev_hash: '0'.repeat(64),
        payload_hash: '0'.repeat(64),
        at: '2026-01-01T00:00:00.000Z',
      }
      const urls: string[] = []
      const client = yield* responder((res) => {
        urls.push(res.req.url ?? '')
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify(
            urls.length === 1
              ? { events: [event], next_cursor: cursor, has_more: true }
              : urls.length === 2
                ? { events: [], next_cursor: cursor, has_more: false }
                : event,
          ),
        )
      })
      const [received] = yield* Stream.runCollect(client.history(event.task))
      assert.equal(received?.actor.kind, 'unknown')
      assert.deepEqual(received?.payload, { user_key: 'text' })
      assert.equal(
        new URL(urls[1] ?? '', 'http://localhost').searchParams.get('after'),
        cursor,
      )
      assert.equal(
        (yield* Effect.flip(client.event(event.task, 'other')))._tag,
        'ProtocolError',
      )
    }),
)

it.effect(
  'invalid file headers release the connection before the caller leaves its scope',
  () =>
    Effect.gen(function* () {
      const closed = Promise.withResolvers<void>()
      const client = yield* responder((res) => {
        res.on('close', () => closed.resolve())
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.write('partial')
      })
      const error = yield* Effect.flip(client.download('task', 'cursor'))
      assert.equal(error._tag, 'ProtocolError')
      yield* Effect.promise(() => closed.promise)
    }),
)

it.effect('never repeats a gate answer after losing its outcome', () =>
  Effect.gen(function* () {
    for (const lost of [true, false]) {
      let requests = 0
      const client = yield* responder((res) => {
        requests++
        if (lost) res.destroy()
        else
          res.writeHead(503, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              error: { code: 'outcome_unknown', message: 'Unknown outcome.' },
            }),
          )
      })
      const error = yield* Effect.flip(
        client.decideGate('task', 'gate', {
          decision: 'approved',
          digest: 'inspected',
        }),
      )
      assert.equal(error._tag, 'OutcomeUnknownError')
      assert.equal(requests, 1)
    }
  }),
)

it.effect('the client rejects truncated files and same-length corruption', () =>
  Effect.gen(function* () {
    const digest =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    let content = 'abc'
    const client = yield* responder((res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': 3,
        'Content-Disposition': 'attachment',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
        'Content-Digest':
          'sha-256=:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=:',
        ETag: `"task:cursor:${digest}"`,
      })
      res.end(content)
    })
    const read = Effect.scoped(
      Effect.flatMap(client.download('task', 'cursor'), (file) =>
        Stream.runDrain(file.bytes),
      ),
    )
    yield* read
    for (content of ['abd', 'ab'])
      assert.equal((yield* Effect.flip(read))._tag, 'IntegrityError')
  }),
)

it.effect(
  'validates verification replies and reads retention beyond the health limit',
  () =>
    Effect.gen(function* () {
      let body: unknown = {
        fits: true,
        events: 4,
        retention: [{ run: 'run', attempt: 1, stream_events: 2 }],
        extra: 'x'.repeat(65536),
      }
      const { verify } = yield* responder((res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      })
      assert.deepEqual(yield* verify('task'), {
        fits: true,
        events: 4,
        retention: [{ run: 'run', attempt: 1, streamEvents: 2 }],
      })
      for (body of [
        { fits: true },
        { fits: false, field: 'head' },
        { fits: true, events: 3, retention: [{ run: 'run', attempt: 1 }] },
      ]) {
        assert.equal((yield* Effect.flip(verify('task')))._tag, 'ProtocolError')
      }
    }),
)

it.effect(
  'ignores additions and rejects incompatible success and error replies',
  () =>
    Effect.gen(function* () {
      let status = 200
      let body = '{"ok":true,"new_field":1}'
      let media = 'application/json'
      const { health } = yield* responder((res) => {
        res.writeHead(status, { 'Content-Type': media, Location: '/other' })
        res.end(body)
      })
      assert.deepEqual(yield* health, { ok: true })
      for (const [code, text, type] of [
        [200, '{"ok":false}'],
        [200, '{}'],
        [200, '{'],
        [200, '{"ok":true}', 'text/html'],
        [201, '{"ok":true}'],
        [302, '{"ok":true}'],
        [500, '{"ok":true}'],
        [401, '{"error":{"code":"unauthorized"}}'],
      ] as const) {
        status = code
        body = text
        media = type ?? 'application/json'
        assert.equal((yield* Effect.flip(health))._tag, 'ProtocolError')
      }
      status = 422
      body =
        '{"error":{"code":"invalid_input","message":"Invalid field.","field":"name","extra":1}}'
      const failure = yield* Effect.flip(health)
      assert.equal(failure._tag, 'ApiError')
      if (failure._tag === 'ApiError')
        assert.deepEqual(failure.error, {
          code: 'invalid_input',
          message: 'Invalid field.',
          field: 'name',
        })
    }),
)

it.effect('distinguishes a closed listener from an invalid reply', () =>
  Effect.gen(function* () {
    const port = yield* Effect.scoped(listenForApi(token, unused))
    assert.equal(
      (yield* Effect.flip(apiClient(port, token).cancel('task')))._tag,
      'ConnectionError',
    )
    assert.equal(
      (yield* Effect.flip(apiClient(port, token).health))._tag,
      'ConnectionError',
    )
  }),
)

it.effect(
  'a stalled recovery write closes once with an uncertain outcome',
  () =>
    Effect.gen(function* () {
      for (const partial of [false, true]) {
        const started = Promise.withResolvers<void>()
        const closed = Promise.withResolvers<void>()
        let requests = 0
        const client = yield* responder((res) => {
          requests++
          res.once('close', () => closed.resolve())
          if (partial) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.write('{', () => started.resolve())
          } else started.resolve()
        })
        let completed = false
        const fiber = yield* Effect.forkChild(
          Effect.flip(client.cancel('task')).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                completed = true
              }),
            ),
          ),
        )
        yield* Effect.promise(() => started.promise)
        yield* /* virtual timer: just before the write deadline */ TestClock.adjust(
          4999,
        )
        assert.isFalse(completed)
        yield* /* virtual timer: expire the write */ TestClock.adjust(1)
        assert.equal((yield* Fiber.join(fiber))._tag, 'OutcomeUnknownError')
        yield* Effect.promise(() => closed.promise)
        assert.equal(requests, 1)
      }
    }),
)

it.effect('never repeats a recovery write after a lost or unusable reply', () =>
  Effect.gen(function* () {
    let requests = 0
    const client = yield* responder((res) => {
      requests++
      if (requests === 1) return res.destroy()
      res.writeHead(requests === 2 ? 503 : 200, {
        'Content-Type': 'application/json',
      })
      res.end(
        requests === 2
          ? JSON.stringify({
              error: { code: 'outcome_unknown', message: 'Commit uncertain.' },
            })
          : '{}',
      )
    })
    for (const write of [
      client.retry('task', { failure: '1' }),
      client.cancel('task'),
      client.raise('task', { durationMs: 123 }),
    ]) {
      assert.equal((yield* Effect.flip(write))._tag, 'OutcomeUnknownError')
    }
    assert.equal(requests, 3)
  }),
)

it.effect(
  'counts streamed health bytes and closes oversized replies before EOF',
  () =>
    Effect.gen(function* () {
      const limit = 64 * 1024
      const json = '{"ok":true,"extra":"é"}'
      const padding = ' '.repeat(limit - Buffer.byteLength(json))
      let mode = 'exact'
      const { health } = yield* responder((res) => {
        res.setHeader('Content-Type', 'application/json')
        if (mode === 'declared') {
          res.setHeader('Content-Length', limit + 1)
          res.flushHeaders()
          return
        }
        res.write(padding)
        res.write(json)
        if (mode === 'exact') res.end()
        else res.write(' ')
      })
      assert.deepEqual(yield* health, { ok: true })
      for (mode of ['streamed', 'declared']) {
        assert.equal((yield* Effect.flip(health))._tag, 'ProtocolError')
      }
    }),
)

it.effect(
  'accepts large results but closes oversized inspection replies before EOF',
  () =>
    Effect.gen(function* () {
      const value = { user_key: 'x'.repeat(70 * 1024) }
      let oversized = false
      const api = yield* responder((res) => {
        res.setHeader('Content-Type', 'application/json')
        if (oversized) {
          res.setHeader('Content-Length', 64 * 1024 * 1024 + 1)
          res.flushHeaders()
          return
        }
        res.end(
          JSON.stringify({
            value,
            stage: 'plan',
            type: 'run.ended',
            visit: 1,
            cursor: 'one',
            run: 'run',
            by_hand: false,
            extra: true,
          }),
        )
      })
      const result = api.result('task', 'plan')
      const reply = yield* result
      assert.deepEqual(reply.value, value)
      assert.notProperty(reply, 'extra')
      oversized = true
      assert.equal((yield* Effect.flip(result))._tag, 'ProtocolError')
      assert.equal((yield* Effect.flip(api.task('task')))._tag, 'ProtocolError')
    }),
)

it.effect(
  'a stalled listener cannot hold the health call past five seconds',
  () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      const { health } = yield* responder((res) => {
        res.once('close', () => closed.resolve())
        started.resolve()
      })
      const fiber = yield* Effect.forkChild(Effect.flip(health))
      yield* Effect.promise(() => started.promise)
      yield* TestClock.adjust(5000)
      assert.equal((yield* Fiber.join(fiber))._tag, 'ConnectionError')
      yield* Effect.promise(() => closed.promise)
    }),
)

it.effect('interrupting a partial reply closes the connection', () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const { health } = yield* responder((res) => {
      res.once('close', () => closed.resolve())
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{', () => started.resolve())
    })
    const fiber = yield* Effect.forkChild(health)
    yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)))
    yield* Effect.promise(() => closed.promise)
  }),
)
