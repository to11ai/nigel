import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Effect, Result, Schema, type SchemaIssue } from 'effect'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { withHalvesReplaced } from '../store/canonical.ts'
import { readContent } from '../store/content.ts'
import type { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { findTask } from '../store/task.ts'
import { readEvent, readPage, verifyThread } from '../store/thread.ts'
import { Failure, Health, PageQuery, Verify } from './contract.ts'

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
  database: Database['Service'],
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
    getRequestListener(apiRoutes(bound.port, token, database).fetch),
  )
  return bound.port
})

function failure(code: string, message: string, field?: string) {
  return Failure.make({
    error: { code, message, ...(field !== undefined && { field }) },
  })
}

type Control = { Variables: { body: unknown } }

function readFailure(
  c: Context<Control>,
  error: { _tag: string },
  field?: string,
) {
  switch (error._tag) {
    case 'CursorError':
      return c.json(failure('invalid_cursor', 'Invalid cursor.', field), 400)
    case 'NotFoundError':
      return c.json(failure('not_found', 'Resource not found.'), 404)
    default:
      return c.json(failure('internal', 'Internal API error.'), 500)
  }
}

const jsonType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i

// Name an unexpected member in full, but report an incomplete input as a unit.
function invalidField(issue: SchemaIssue.Issue) {
  const path: PropertyKey[] = []
  while (issue._tag === 'Composite' || issue._tag === 'Pointer') {
    if (issue._tag === 'Composite') issue = issue.issues[0]
    else {
      path.push(...issue.path)
      issue = issue.issue
    }
  }
  if (!path.length) return undefined
  return (
    issue._tag === 'UnexpectedKey' ? path.join('.') : String(path[0])
  ).replaceAll('\u0000', '\ufffd')
}

function controlBody(limit: number): MiddlewareHandler<Control> {
  return async (c, next) => {
    if (
      !jsonType.test(c.req.header('Content-Type') ?? '') ||
      (c.req.header('Content-Encoding') ?? 'identity').toLowerCase() !==
        'identity'
    )
      return c.json(
        failure('unsupported_media_type', 'Expected uncompressed UTF-8 JSON.'),
        415,
      )
    const tooLarge = () =>
      c.json(failure('body_too_large', 'Request exceeds the byte limit.'), 413)
    if (Number(c.req.header('Content-Length')) > limit) return tooLarge()
    const chunks: Uint8Array[] = []
    let bytes = 0
    const stream = c.req.raw.body
    if (stream) {
      // Why leave cleanup to the adapter: cancelling the stream can close the socket before the 413.
      const reader = stream.getReader()
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > limit) return tooLarge()
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
    }
    let raw: unknown
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.concat(chunks, bytes),
      )
      raw = JSON.parse(text)
    } catch {
      return c.json(failure('invalid_json', 'Expected valid UTF-8 JSON.'), 400)
    }
    const repaired = Effect.runSync(Effect.result(withHalvesReplaced(raw)))
    if (Result.isFailure(repaired))
      return c.json(
        failure('invalid_input', 'Conflicting names or excessive nesting.'),
        422,
      )
    c.set('body', repaired.success)
    await next()
  }
}

export function apiRoutes(
  port: number,
  token: string,
  database: Database['Service'],
) {
  const app = new Hono<Control>()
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
  const readTask = <A, E>(
    c: Context<Control, `/tasks/:id/${string}`>,
    read: (task: string) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      findTask(database, c.req.param('id')).pipe(
        Effect.flatMap(read),
        Effect.result,
      ),
      { signal: c.req.raw.signal },
    )
  const noQuery: MiddlewareHandler<Control> = async (c, next) => {
    const field = new URL(c.req.url).searchParams.keys().next().value
    if (field !== undefined)
      return c.json(failure('invalid_input', 'Unexpected field.', field), 422)
    await next()
  }
  app.get('/tasks/:id/events/:cursor', noQuery, async (c) => {
    const result = await readTask(c, (task) =>
      readEvent(database, task, c.req.param('cursor')),
    )
    if (Result.isFailure(result))
      return readFailure(c, result.failure, 'cursor')
    return result.success
      ? c.json(result.success)
      : c.json(failure('not_found', 'Event not retained.'), 404)
  })
  app.get('/tasks/:id/contents/:digest', noQuery, async (c) => {
    const result = await readTask(c, (task) =>
      readContent(database, task, c.req.param('digest')),
    )
    return Result.isFailure(result)
      ? readFailure(c, result.failure)
      : c.text(result.success)
  })
  app.get('/tasks/:id/events', async (c) => {
    const query = new URL(c.req.url).searchParams
    const decoded = Schema.decodeResult(PageQuery)(Object.fromEntries(query), {
      onExcessProperty: 'error',
    })
    if (Result.isFailure(decoded))
      return c.json(
        failure(
          'invalid_input',
          'Invalid event query.',
          invalidField(decoded.failure.issue),
        ),
        422,
      )
    for (const field of query.keys()) {
      if (query.getAll(field).length > 1)
        return c.json(failure('invalid_input', 'Repeated field.', field), 422)
    }
    const result = await readTask(c, (task) =>
      readPage(database, task, decoded.success),
    )
    if (Result.isSuccess(result)) return c.json(result.success)
    return readFailure(c, result.failure, 'after')
  })
  const limits = defaults.controlBytes
  app.post('/definitions', controlBody(limits.definition))
  app.post('/tasks', controlBody(limits.task))
  app.post('/tasks/:id/gates/:name/signal', controlBody(limits.signal))
  app.post('/tasks/:id/verify', controlBody(limits.other), async (c) => {
    const decoded = Schema.decodeUnknownResult(Verify)(c.var.body, {
      onExcessProperty: 'error',
    })
    if (Result.isFailure(decoded))
      return c.json(
        failure(
          'invalid_input',
          'Invalid verification input.',
          invalidField(decoded.failure.issue),
        ),
        422,
      )
    const { head } = decoded.success
    const result = await readTask(c, (task) =>
      verifyThread(database, task, head),
    )
    if (Result.isSuccess(result)) {
      const verdict = result.success
      return !verdict.fits && verdict.field === 'head'
        ? c.json({ fits: false, cursor: verdict.cursor, field: 'head' })
        : c.json(verdict)
    }
    return readFailure(c, result.failure, 'head')
  })
  return app
}
