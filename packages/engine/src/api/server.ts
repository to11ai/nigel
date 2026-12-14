import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Effect, Schema } from 'effect'
import { Hono } from 'hono'
import { Failure, Health } from './contract.ts'
import { downloads, type FileStore } from './files.ts'

export class ApiListenerError extends Schema.TaggedError<ApiListenerError>()(
  'ApiListenerError',
  {
    message: Schema.String,
    cause: Schema.Defect(),
    code: Schema.optional(Schema.String),
  },
) {}

export const listenForApi = Effect.fnUntraced(function* (
  token: string,
  files?: FileStore,
) {
  const listener = createServer()
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => once(listener.listen(0, '127.0.0.1'), 'listening'),
      catch: (cause) =>
        new ApiListenerError({
          message: 'Cannot start the local API.',
          cause,
          code: (cause as NodeJS.ErrnoException).code,
        }),
    }),
    () =>
      Effect.promise(() => {
        const closed = once(listener, 'close')
        listener.close()
        listener.closeAllConnections()
        return closed
      }),
  )
  const bound = listener.address()
  if (!bound || typeof bound === 'string')
    return yield* Effect.die('Expected a TCP listener')
  listener.on(
    'request',
    getRequestListener(apiRoutes(bound.port, token, files).fetch),
  )
  return bound.port
})

function failure(code: string, message: string) {
  return Failure.make({ error: { code, message } })
}

export function apiRoutes(port: number, token: string, files?: FileStore) {
  const app = new Hono()
  const host = `127.0.0.1:${port}`
  const expected = Buffer.from(token)
  app.use('*', async (c, next) => {
    if (c.req.header('Host') !== host)
      return c.json(failure('wrong_host', 'Expected the local API host.'), 403)
    const origin = c.req.header('Origin')
    if (origin !== undefined && origin !== `http://${host}`)
      return c.json(failure('wrong_origin', 'Unexpected request origin.'), 403)
    const bearer = /^Bearer +(.+)$/i.exec(
      c.req.header('Authorization') ?? '',
    )?.[1]
    const supplied = Buffer.from(bearer ?? '')
    if (
      !bearer ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json(
        failure('unauthorized', 'A valid API token is required.'),
        401,
      )
    }
    await next()
  })
  app.notFound((c) => c.json(failure('not_found', 'Route not found.'), 404))
  app.onError((_error, c) =>
    c.json(failure('internal', 'Internal API error.'), 500),
  )
  app.get('/health', (c) => c.json(Health.make({ ok: true })))
  if (files) app.get('/tasks/:id/files/:cursor', downloads(files))
  return app
}
