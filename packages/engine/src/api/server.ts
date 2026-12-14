import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Effect, Option, Schema } from 'effect'
import { type Context, Hono } from 'hono'
import { currentResult, inspectTask } from '../engine/inspection.ts'
import { Database } from '../store/database.ts'
import { CurrentResult, Failure, Health, TaskDetail } from './contract.ts'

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
  full?: () => boolean,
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
  const db = Option.getOrUndefined(yield* Effect.serviceOption(Database))
  listener.on(
    'request',
    getRequestListener(apiRoutes(bound.port, token, db, full).fetch),
  )
  return bound.port
})

function failure(code: string, message: string) {
  return Failure.make({ error: { code, message } })
}

export function apiRoutes(
  port: number,
  token: string,
  db?: Database['Service'],
  full?: () => boolean,
) {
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
  const inspect = async (
    c: Context,
    read: Effect.Effect<
      Response,
      Effect.Error<ReturnType<typeof currentResult | typeof inspectTask>>,
      Database
    >,
  ) => {
    const invalid = (field: string) =>
      c.json(
        Failure.make({
          error: {
            code: 'invalid_input',
            field,
            message: 'Invalid request field.',
          },
        }),
        422,
      )
    const field = new URL(c.req.url).searchParams.keys().next().value
    if (field !== undefined) return invalid(field)
    if (!db) return c.json(failure('unavailable', 'Database unavailable.'), 503)
    return Effect.runPromise(
      read.pipe(
        Effect.provideService(Database, db),
        Effect.catchTags({
          NotFoundError: () =>
            Effect.succeed(
              c.json(failure('not_found', 'Task not found.'), 404),
            ),
          TaskRefusedError: (e) => Effect.succeed(invalid(e.input)),
        }),
      ),
      { signal: c.req.raw.signal },
    )
  }
  app.get('/tasks/:id/results/:stage', (c) =>
    inspect(
      c,
      currentResult({
        task: c.req.param('id'),
        stage: c.req.param('stage'),
      }).pipe(
        Effect.map((result) => {
          if (result.refused === undefined)
            return c.json(Schema.encodeSync(CurrentResult)(result))
          if (result.refused === 'result_removed')
            return c.json(failure(result.refused, 'Result removed.'), 409)
          return c.json(
            failure(result.refused, 'No result for this stage.'),
            404,
          )
        }),
      ),
    ),
  )
  app.get('/tasks/:id', (c) =>
    inspect(
      c,
      inspectTask({ task: c.req.param('id') }).pipe(
        Effect.map((view) =>
          c.json(
            Schema.encodeSync(TaskDetail)({
              ...view,
              queuedRun:
                view.run?.state === 'queued'
                  ? { id: view.run.id, waitsForPlace: full?.() ?? null }
                  : null,
            }),
          ),
        ),
      ),
    ),
  )
  return app
}
