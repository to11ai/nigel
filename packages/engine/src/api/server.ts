import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Effect, Result, Schema, type SchemaIssue } from 'effect'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { createTask } from '../engine/create.ts'
import { currentResult, inspectTask } from '../engine/inspection.ts'
import type { BlobStore } from '../runner/blobs.ts'
import { withHalvesReplaced } from '../store/canonical.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { findTask } from '../store/task.ts'
import { verifyThread } from '../store/thread.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import {
  CreateTask,
  CurrentResult,
  Failure,
  Health,
  TaskDetail,
  Verify,
} from './contract.ts'
import { downloads } from './files.ts'
import type { WriteOptions } from './writes.ts'

interface ApiOptions {
  readonly writes?: WriteOptions
  readonly full?: (() => boolean) | undefined
  readonly blobs?: BlobStore
}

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
  options?: ApiOptions,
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
    getRequestListener(apiRoutes(bound.port, token, database, options).fetch),
  )
  return bound.port
})

function failure(code: string, message: string, field?: string) {
  return Failure.make({
    error: { code, message, ...(field !== undefined && { field }) },
  })
}

type Control = { Variables: { body: unknown } }

const jsonType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i

// Name an unexpected member in full, but report an incomplete input as a unit.
function invalidField(issue: SchemaIssue.Issue) {
  const path: PropertyKey[] = []
  while (
    issue._tag === 'Composite' ||
    issue._tag === 'Pointer' ||
    issue._tag === 'Encoding'
  ) {
    if (issue._tag === 'Composite') issue = issue.issues[0]
    else {
      if (issue._tag === 'Pointer') path.push(...issue.path)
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
  { full, blobs, writes }: ApiOptions = {},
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
  if (blobs) app.get('/tasks/:id/files/:cursor', downloads(database, blobs))
  const inspect = async (
    c: Context<Control>,
    read: Effect.Effect<
      Response,
      Effect.Error<ReturnType<typeof currentResult | typeof inspectTask>>,
      Database
    >,
  ) => {
    const invalid = (field: string) =>
      c.json(
        failure(
          'invalid_input',
          'Invalid request field.',
          field.replaceAll('\u0000', '\ufffd'),
        ),
        422,
      )
    const field = new URL(c.req.url).searchParams.keys().next().value
    if (field !== undefined) return invalid(field)
    return Effect.runPromise(
      read.pipe(
        Effect.provideService(Database, database),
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
  const limits = defaults.controlBytes
  app.post('/definitions', controlBody(limits.definition))
  app.post('/tasks', controlBody(limits.task), async (c) => {
    const decoded = Schema.decodeUnknownResult(CreateTask)(c.var.body, {
      onExcessProperty: 'error',
    })
    const invalid = (field?: string) =>
      c.json(failure('invalid_input', 'Invalid creation input.', field), 422)
    const extra = new URL(c.req.url).searchParams.keys().next().value
    if (extra !== undefined)
      return invalid(extra.replaceAll('\u0000', '\ufffd'))
    if (Result.isFailure(decoded))
      return invalid(invalidField(decoded.failure.issue))
    if (!writes)
      return c.json(failure('unavailable', 'Writes unavailable.'), 503)
    const {
      title,
      body = '',
      labels = [],
      keepPossibleSecrets,
      ...input
    } = decoded.success
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const checked = yield* writes.content.check(
          { title, body, labels },
          keepPossibleSecrets,
        )
        const task = yield* createTask({
          ...input,
          title: checked.content.title as string,
          body: checked.content.body as string,
          labels,
          writer: 'person',
          actor: { ...writes.user, kind: 'user' },
        })
        return { ...task, ...(checked.masking && { masking: checked.masking }) }
      }).pipe(
        Effect.provideService(Database, database),
        Effect.provideService(TransactionClock, writes.clock),
        Effect.result,
      ),
      { signal: c.req.raw.signal },
    )
    if (Result.isSuccess(result))
      return c.json(result.success, result.success.replayed ? 200 : 201)
    const error = result.failure
    switch (error._tag) {
      case 'ContentError':
        return c.json(
          failure(error.code, error.message, error.field),
          error.status,
        )
      case 'NotFoundError':
        return c.json(failure('not_found', 'Project not found.'), 404)
      case 'TaskRefusedError':
        return invalid(
          error.input === 'creationRef' ? 'creation_ref' : error.input,
        )
      case 'CreationConflictError':
        return c.json(
          failure(
            error.code,
            error.code === 'creation_conflict'
              ? 'Creation reference already used with different input.'
              : 'Creation input removed.',
          ),
          409,
        )
      case 'NoAnswerError':
        return c.json(
          failure('outcome_unknown', 'The task may have been created.'),
          503,
        )
      default:
        return c.json(failure('internal', 'Internal API error.'), 500)
    }
  })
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
    const result = await Effect.runPromise(
      findTask(database, c.req.param('id')).pipe(
        Effect.flatMap((task) => verifyThread(database, task, head)),
        Effect.result,
      ),
      { signal: c.req.raw.signal },
    )
    if (Result.isSuccess(result)) {
      const verdict = result.success
      return !verdict.fits && verdict.field === 'head'
        ? c.json({ fits: false, cursor: verdict.cursor, field: 'head' })
        : c.json(verdict)
    }
    switch (result.failure._tag) {
      case 'CursorError':
        return c.json(
          failure('invalid_cursor', 'Invalid retained cursor.', 'head'),
          400,
        )
      case 'NotFoundError':
        return c.json(failure('not_found', 'Task not found.'), 404)
      default:
        return c.json(failure('internal', 'Internal API error.'), 500)
    }
  })
  return app
}
