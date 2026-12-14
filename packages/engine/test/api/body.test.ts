import { request } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'

const token = 'local-control'
const headers = {
  host: '127.0.0.1:4321',
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
}
const unused = {
  query: () => Effect.die('Unexpected query'),
  transaction: () => Effect.die('Unexpected transaction'),
}
const verify = '/tasks/missing/verify'

it('rejects unknown, repeated and invalid history fields before reading', async () => {
  const app = apiRoutes(4321, token, unused)
  for (const [path, field] of [
    ['events?actor=a', 'actor'],
    ['events?after=a&after=b', 'after'],
    ['events?class=all', 'class'],
    ['events/a?after=b', 'after'],
    ['contents/a?owner=a', 'owner'],
  ] as const) {
    const response = await app.request(`/tasks/missing/${path}`, { headers })
    assert.equal(response.status, 422)
    assert.equal((await response.json()).error.field, field)
  }
})

it('rejects invalid bytes, incomplete heads and unknown fields without echoing values', async () => {
  const app = apiRoutes(4321, token, unused)
  for (const [body, status, field] of [
    [new Uint8Array([34, 255, 34]), 400],
    ['{', 400],
    ['null', 422],
    ['[]', 422],
    ['{"actor":"private"}', 422, 'actor'],
    ['{"head":{"cursor":"private"}}', 422, 'head'],
    ['{"head":{"hash":"private"}}', 422, 'head'],
    [
      '{"head":{"cursor":"c","hash":"private","owner":true}}',
      422,
      'head.owner',
    ],
    ['{"head":{"cursor":"c","hash":"private\\u0000"}}', 422, 'head'],
    ['{"\\ud800":1}', 422, '�'],
    ['{"\\ud800":1,"�":2}', 422],
  ] as const) {
    const res = await app.request(verify, { method: 'POST', headers, body })
    assert.equal(res.status, status)
    const reply = await res.json()
    assert.equal(
      reply.error.code,
      status === 400 ? 'invalid_json' : 'invalid_input',
    )
    assert.equal(reply.error.field, field)
    assert.notInclude(JSON.stringify(reply), 'private')
  }
})

for (const [path, limit] of [
  ['/definitions', 32 * 1024 * 1024],
  ['/tasks', 2 * 1024 * 1024],
  ['/tasks/id/gates/name/signal', 1024 * 1024],
  [verify, 512 * 1024],
] as const) {
  it.effect(
    `counts declared and chunked bytes before parsing ${path}`,
    () =>
      Effect.gen(function* () {
        const port = yield* listenForApi(token, unused)
        for (const declared of [true, false])
          for (const over of [false, true]) {
            const response = yield* Effect.promise(
              (signal) =>
                new Promise<{ status: number | undefined; code: string }>(
                  (resolve, reject) => {
                    const req = request(
                      {
                        hostname: '127.0.0.1',
                        port,
                        path,
                        method: 'POST',
                        agent: false,
                        signal,
                        headers: {
                          ...headers,
                          host: `127.0.0.1:${port}`,
                          ...(declared && {
                            'content-length': limit + Number(over),
                          }),
                        },
                      },
                      (res) => {
                        let body = ''
                        res.on('data', (chunk) => {
                          body += chunk
                        })
                        res.on('end', () =>
                          resolve({
                            status: res.statusCode,
                            code: JSON.parse(body).error.code,
                          }),
                        )
                      },
                    ).on('error', reject)
                    // Why no EOF on overflow: the server must answer without waiting for it.
                    if (declared && over) return req.flushHeaders()
                    req.write(Buffer.alloc(limit - 2, 32))
                    req.write('é')
                    if (over) req.write(' ')
                    else req.end()
                  },
                ),
            )
            assert.deepEqual(
              response,
              over
                ? { status: 413, code: 'body_too_large' }
                : { status: 400, code: 'invalid_json' },
            )
          }
      }),
    20000,
  )
}

it('checks host, token and representation before reading JSON', async () => {
  const app = apiRoutes(4321, token, unused)
  for (const [change, status, code] of [
    [{ host: 'wrong', authorization: '' }, 403, 'wrong_host'],
    [{ authorization: '' }, 401, 'unauthorized'],
    [{ 'content-type': 'text/plain' }, 415, 'unsupported_media_type'],
    [
      { 'content-type': 'application/json; charset=ascii' },
      415,
      'unsupported_media_type',
    ],
    [{ 'content-encoding': 'gzip' }, 415, 'unsupported_media_type'],
    [{ 'content-length': '524289' }, 413, 'body_too_large'],
  ] as const) {
    const req = new Request(`http://${headers.host}${verify}`, {
      method: 'POST',
      headers: { ...headers, ...change },
      body: '{}',
    })
    const res = await app.request(req)
    assert.equal(res.status, status)
    assert.equal((await res.json()).error.code, code)
    assert.isFalse(req.bodyUsed)
  }
})
