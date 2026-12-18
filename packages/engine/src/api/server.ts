import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  getRequestListener,
  type Http2Bindings,
  type HttpBindings,
} from '@hono/node-server'
import { DateTime, Effect, Result, Schema, type SchemaIssue } from 'effect'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { decideGate, signalGate } from '../engine/answer.ts'
import type { fileActions } from '../engine/background.ts'
import { createTask } from '../engine/create.ts'
import { readGate } from '../engine/gates.ts'
import {
  conditionReads,
  currentResult,
  inspectTask,
  recentTasks,
  TaskFilters,
} from '../engine/inspection.ts'
import { cancelTask, moveTask, raiseBudget } from '../engine/move.ts'
import { handInResult, retryTask } from '../engine/retry.ts'
import type { BlobStore } from '../runner/blobs.ts'
import { Admission } from '../runs/admission.ts'
import {
  acceptExecutionRisk,
  executionRecovery,
  RecoveryOwner,
} from '../runs/recovery.ts'
import { withHalvesReplaced } from '../store/canonical.ts'
import { readContent } from '../store/content.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { removePayload } from '../store/removal.ts'
import { applyDefinition } from '../store/snapshots.ts'
import { findTask } from '../store/task.ts'
import { readEvent, readPage, verifyThread } from '../store/thread.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import {
  AcceptRisk,
  ActivityQuery,
  Applied,
  Apply,
  CreateTask,
  Creation,
  CurrentResult,
  Decision,
  ExecutionRecovery,
  Failure,
  GateReply,
  Health,
  ManualReceipt,
  ManualResult,
  Move,
  Opening,
  PageQuery,
  Raise,
  Recovered,
  Recovery,
  Redirect,
  Removal,
  RemovePayload,
  Retry,
  Signal,
  SteeringText,
  TaskDetail,
  TaskList,
  Upload,
  uploadType,
  Verify,
} from './contract.ts'
import { downloads } from './files.ts'
import { liveReads } from './live.ts'
import { steer } from './steering.ts'
import { uploadReader } from './uploads.ts'
import { trackCommit, type WriteOptions } from './writes.ts'

interface ApiOptions {
  readonly port?: number
  readonly closeOn?: AbortSignal
  readonly ready?: () => boolean
  readonly full?: (() => boolean) | undefined
  readonly blobs?: BlobStore
  readonly actions?: Effect.Success<typeof fileActions>
  readonly writes?: WriteOptions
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
  let closed: Promise<unknown[]> | undefined
  const close = () => {
    if (closed) return closed
    closed = once(listener, 'close')
    listener.close()
    listener.closeAllConnections()
    return closed
  }
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        once(listener.listen(options?.port ?? 0, '127.0.0.1'), 'listening'),
      catch: (cause) =>
        new ApiListenerError({
          message: 'Cannot start the local API.',
          cause,
          code: (cause as NodeJS.ErrnoException).code,
        }),
    }),
    () =>
      Effect.promise(() => {
        options?.closeOn?.removeEventListener('abort', close)
        return close()
      }),
  )
  const bound = listener.address()
  if (!bound || typeof bound === 'string')
    return yield* Effect.die('Expected a TCP listener')
  const live = liveReads(database)
  yield* Effect.forkScoped(live.listen)
  const handle = getRequestListener(
    apiRoutes(bound.port, token, database, options, live).fetch,
  )
  listener.on('request', handle)
  listener.on('checkContinue', handle)
  if (options?.closeOn?.aborted) close()
  else options?.closeOn?.addEventListener('abort', close, { once: true })
  return bound.port
})

function failure(code: string, message: string, field?: string) {
  return Failure.make({
    error: { code, message, ...(field !== undefined && { field }) },
  })
}

type Control = {
  Bindings: HttpBindings | Http2Bindings
  Variables: { body: unknown; upload?: ReturnType<typeof uploadReader> }
}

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

const isUpload = (c: Context<Control>) =>
  c.req.path === '/tasks' &&
  c.req.header('Content-Type')?.toLowerCase() === uploadType

function controlBody(
  limit: number,
  bodyless = false,
): MiddlewareHandler<Control> {
  return async (c, next) => {
    const upload = isUpload(c)
    if (
      (!upload &&
        !bodyless &&
        !jsonType.test(c.req.header('Content-Type') ?? '')) ||
      (c.req.header('Content-Encoding') ?? 'identity').toLowerCase() !==
        'identity'
    )
      return c.json(
        failure('unsupported_media_type', 'Expected uncompressed UTF-8 JSON.'),
        415,
      )
    const tooLarge = () =>
      c.json(failure('body_too_large', 'Request exceeds the byte limit.'), 413)
    if (!upload && Number(c.req.header('Content-Length')) > limit)
      return tooLarge()
    // Why wait: an upload still in flight can obscure an early refusal when the socket closes.
    if (c.req.header('Expect')?.toLowerCase() === '100-continue')
      c.env?.outgoing.writeContinue()
    const chunks: Uint8Array[] = []
    let bytes = 0
    const stream = c.req.raw.body
    if (stream) {
      // Why cancel only on disconnect: cancellation can close the socket before a refusal arrives.
      const reader = stream.getReader()
      const signal = upload ? c.req.raw.signal : undefined
      const cancel = () => {
        void reader.cancel().catch(() => {})
      }
      if (signal?.aborted) cancel()
      else signal?.addEventListener('abort', cancel)
      try {
        if (upload) {
          const source = uploadReader(reader)
          let metadata: Buffer | undefined
          try {
            metadata = await source.metadata()
          } catch {
            return c.json(
              failure('invalid_input', 'Incomplete file metadata.'),
              422,
            )
          }
          if (!metadata) return tooLarge()
          c.set('upload', source)
          return await decodeBody(c, next, metadata)
        }
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > limit) return tooLarge()
          chunks.push(value)
        }
      } finally {
        signal?.removeEventListener('abort', cancel)
        reader.releaseLock()
      }
    }
    if (bodyless && !bytes) return next()
    if (bodyless && !jsonType.test(c.req.header('Content-Type') ?? ''))
      return c.json(
        failure('invalid_input', 'Skip takes no body.', 'body'),
        422,
      )
    return decodeBody(c, next, Buffer.concat(chunks, bytes))
  }
}

async function decodeBody(
  c: Context<Control>,
  next: () => Promise<void>,
  bytes: Buffer,
) {
  let raw: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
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

export function apiRoutes(
  port: number,
  token: string,
  database: Database['Service'],
  { full, blobs, actions, writes, ready }: ApiOptions = {},
  live = liveReads(database),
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
    if (
      (ready &&
        !ready() &&
        c.req.method !== 'GET' &&
        c.req.method !== 'HEAD') ||
      (c.req.method === 'POST' &&
        isUpload(c) &&
        (!actions || !blobs || !writes))
    )
      return c.json(failure('unavailable', 'Writes are unavailable.'), 503)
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
  app.get('/tasks/:id/wait', live.wait)
  app.get('/tasks/:id/recovery', noQuery, async (c) => {
    const result = await readTask(c, (task) =>
      executionRecovery({ task }).pipe(
        Effect.provideService(Database, database),
      ),
    )
    if (Result.isFailure(result)) return readFailure(c, result.failure)
    return c.json(Schema.encodeSync(ExecutionRecovery)(result.success))
  })
  app.get('/tasks/:id/events/stream', live.stream)
  app.get('/tasks/:id/events/:cursor/reads', noQuery, async (c) => {
    const result = await readTask(c, (task) =>
      conditionReads(database, task, c.req.param('cursor')),
    )
    if (Result.isFailure(result))
      return readFailure(c, result.failure, 'cursor')
    return result.success
      ? c.json(result.success)
      : c.json(failure('not_found', 'Condition not found.'), 404)
  })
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
    const decoded = Schema.decodeResult(
      query.has('view') ? ActivityQuery : PageQuery,
    )(Object.fromEntries(query), {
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
    if (
      query.has('recent') &&
      (query.has('after') || !/^\d+$/u.test(query.get('recent') ?? ''))
    )
      return c.json(
        failure(
          'invalid_input',
          'Invalid recent count or conflicting cursor.',
          'recent',
        ),
        422,
      )
    const result = await readTask(c, (task) =>
      readPage(database, task, decoded.success),
    )
    if (Result.isSuccess(result)) return c.json(result.success)
    return readFailure(
      c,
      result.failure,
      'field' in result.failure || query.get('through')?.includes('\0')
        ? 'through'
        : 'after',
    )
  })
  if (blobs)
    app.get('/tasks/:id/files/:cursor', noQuery, downloads(database, blobs))
  const inspect = async (
    c: Context<Control>,
    read: Effect.Effect<
      Response,
      Effect.Error<
        ReturnType<
          typeof currentResult | typeof inspectTask | typeof decideGate
        >
      >,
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
  app.get('/tasks/:id/gates/:name', (c) =>
    inspect(
      c,
      Effect.gen(function* () {
        const task = yield* findTask(database, c.req.param('id'))
        const opening = yield* readGate({ task, gate: c.req.param('name') })
        if (opening.refused !== undefined)
          return c.json(failure(opening.refused, 'Gate unavailable.'), 409)
        return c.json(
          Opening.make({
            ...opening,
            task,
            deadline: DateTime.formatIso(opening.deadline),
            subject: opening.subject as Schema.Json,
          }),
        )
      }),
    ),
  )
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
  app.get('/tasks', async (c) => {
    const query = new URL(c.req.url).searchParams
    const decoded = Schema.decodeResult(TaskFilters)(
      Object.fromEntries(query),
      { onExcessProperty: 'error' },
    )
    if (Result.isFailure(decoded))
      return c.json(
        failure(
          'invalid_input',
          'Invalid task filter.',
          invalidField(decoded.failure.issue),
        ),
        422,
      )
    for (const field of query.keys()) {
      if (query.getAll(field).length > 1)
        return c.json(failure('invalid_input', 'Repeated field.', field), 422)
    }
    const tasks = await Effect.runPromise(
      recentTasks(decoded.success).pipe(
        Effect.provideService(Database, database),
      ),
      { signal: c.req.raw.signal },
    )
    return c.json(Schema.encodeSync(TaskList)({ tasks }))
  })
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
  const withText =
    (action: 'comment' | 'answer' | 'redirect') =>
    async (c: Context<Control>) => {
      const strict = { onExcessProperty: 'error' } as const
      const decoded =
        action === 'redirect'
          ? Result.map(
              Schema.decodeUnknownResult(Redirect)(c.var.body, strict),
              (input) => ({ action, ...input }),
            )
          : Result.map(
              Schema.decodeUnknownResult(SteeringText)(c.var.body, strict),
              (input) => ({ action, ...input }),
            )
      if (decoded._tag === 'Failure')
        return c.json(
          failure(
            'invalid_input',
            'Invalid steering input.',
            invalidField(decoded.failure.issue),
          ),
          422,
        )
      return steer(c, database, writes, decoded.success)
    }
  app.post(
    '/tasks/:id/comments',
    controlBody(limits.other),
    withText('comment'),
  )
  app.post(
    '/tasks/:id/redirect',
    controlBody(limits.other),
    withText('redirect'),
  )
  app.post(
    '/tasks/:id/questions/:number/answer',
    controlBody(limits.other),
    withText('answer'),
  )
  app.post(
    '/tasks/:id/questions/:number/skip',
    controlBody(limits.other, true),
    async (c) => {
      if (c.var.body !== undefined) {
        const field =
          c.var.body &&
          typeof c.var.body === 'object' &&
          !Array.isArray(c.var.body)
            ? Object.keys(c.var.body)[0]
            : undefined
        return c.json(
          failure(
            'invalid_input',
            'Skip takes no body.',
            field?.replaceAll('\u0000', '\ufffd') ?? 'body',
          ),
          422,
        )
      }
      return steer(c, database, writes, { action: 'skip' })
    },
  )
  let applying = 0
  const capacity: MiddlewareHandler<Control> = async (c, next) => {
    if (applying >= defaults.applications.concurrent) {
      c.header('Retry-After', '1')
      return c.json(
        failure('capacity_exceeded', 'Too many definition applications.'),
        503,
      )
    }
    applying++
    try {
      await next()
    } finally {
      applying--
    }
  }
  app.post(
    '/definitions',
    capacity,
    controlBody(limits.definition),
    async (c) => {
      if (!writes)
        return c.json(failure('unavailable', 'Writes are unavailable.'), 503)
      const input = Schema.decodeUnknownResult(Apply)(c.var.body, {
        onExcessProperty: 'error',
      })
      if (Result.isFailure(input))
        return c.json(
          failure(
            'invalid_input',
            'Invalid definition input.',
            invalidField(input.failure.issue),
          ),
          422,
        )
      const { files, project, keepPossibleSecrets } = input.success
      const commit = trackCommit(database)
      const result = await Effect.runPromise(
        writes.content.check({ files }, keepPossibleSecrets).pipe(
          Effect.flatMap(() =>
            applyDefinition(
              files,
              { ...writes.user, kind: 'user' },
              { project },
            ),
          ),
          Effect.provideService(Database, commit.database),
          Effect.provideService(TransactionClock, writes.clock),
          Effect.scoped,
          Effect.result,
        ),
        { signal: c.req.raw.signal },
      )
      if (Result.isFailure(result)) {
        const error = result.failure
        switch (error._tag) {
          case 'ContentError':
            return c.json(
              failure(error.code, error.message, error.field),
              error.status,
            )
          case 'NotFoundError':
            return c.json(
              failure('not_found', 'Project not found.', 'project'),
              404,
            )
          case 'NoAnswerError':
            return commit.noAnswer()
          default:
            return c.json(failure('internal', 'Internal API error.'), 500)
        }
      }
      const reply = result.success
      if (!reply.applied)
        return c.json(
          Failure.make({
            error: {
              code: 'invalid_definition',
              message: 'Invalid definition.',
              problems: reply.problems,
            },
          }),
          422,
        )
      return c.json(Schema.encodeSync(Applied)(reply))
    },
  )
  app.post('/tasks', controlBody(limits.task), noQuery, async (c) => {
    const source = c.var.upload
    const decoded = source
      ? Schema.decodeUnknownResult(Upload)(c.var.body, {
          onExcessProperty: 'error',
        })
      : Schema.decodeUnknownResult(CreateTask)(c.var.body, {
          onExcessProperty: 'error',
        })
    const invalid = (field?: string) =>
      c.json(failure('invalid_input', 'Invalid creation input.', field), 422)
    if (decoded._tag === 'Failure')
      return invalid(invalidField(decoded.failure.issue))
    if (!writes)
      return c.json(failure('unavailable', 'Writes are unavailable.'), 503)
    const upload = 'files' in decoded.success ? decoded.success : undefined
    const {
      title,
      body = '',
      labels = [],
      keepPossibleSecrets,
      ...input
    } = 'task' in decoded.success ? decoded.success.task : decoded.success
    const commit = trackCommit(database)
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { content, masking, binary } = yield* writes.content.check(
          {
            title,
            body,
            labels,
            paths: upload?.files.map(({ path }) => path),
          },
          keepPossibleSecrets,
        )
        const files =
          source && upload && blobs && actions
            ? yield* source
                .receive(upload.files, blobs, actions, binary)
                .pipe(Effect.provideService(Database, database))
            : undefined
        const task = yield* createTask({
          ...input,
          files,
          title: content.title as string,
          body: content.body as string,
          labels,
          writer: 'person',
          actor: { ...writes.user, kind: 'user' },
        })
        return Creation.make({ ...task, ...(masking && { masking }) })
      }).pipe(
        Effect.provideService(Database, commit.database),
        Effect.provideService(TransactionClock, writes.clock),
        Effect.scoped,
        Effect.result,
      ),
      { signal: c.req.raw.signal },
    )
    if (Result.isSuccess(result))
      return c.json(result.success, result.success.replayed ? 200 : 201)
    const error = result.failure
    switch (error._tag) {
      case 'BlobError':
        return c.json(failure('unavailable', 'Cannot store input files.'), 503)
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
        return commit.noAnswer()
      default:
        return c.json(failure('internal', 'Internal API error.'), 500)
    }
  })
  for (const [route, limit, schema] of [
    ['signal', limits.signal, Signal],
    ['decision', limits.other, Decision],
  ] as const) {
    app.post(
      `/tasks/:id/gates/:name/${route}`,
      controlBody(limit),
      async (c) => {
        const decoded = Schema.decodeUnknownResult(schema)(c.var.body, {
          onExcessProperty: 'error',
        })
        if (Result.isFailure(decoded))
          return c.json(
            failure(
              'invalid_input',
              'Invalid gate answer.',
              invalidField(decoded.failure.issue),
            ),
            422,
          )
        if (!writes)
          return c.json(failure('unavailable', 'Writes unavailable.'), 503)
        const input = decoded.success
        const commit = trackCommit(database)
        return inspect(
          c,
          Effect.gen(function* () {
            const task = yield* findTask(commit.database, c.req.param('id'))
            const checked = yield* Effect.result(
              writes.content.check(
                'payload' in input
                  ? { payload: input.payload }
                  : { note: input.note },
                input.keepPossibleSecrets,
              ),
            )
            if (Result.isFailure(checked)) {
              const { code, message, field, status } = checked.failure
              return c.json(failure(code, message, field), status)
            }
            const { content, masking } = checked.success
            const common = {
              task,
              gate: c.req.param('name'),
              actor: { ...writes.user, kind: 'user' as const },
              writer: 'person' as const,
              digest: input.digest,
              board: input.board ?? 'api',
              shown: input.shown ?? 'none',
            }
            const answer =
              'decision' in input
                ? decideGate({
                    ...common,
                    decision: input.decision,
                    note: content.note,
                  })
                : signalGate({ ...common, payload: content.payload })
            const result = yield* answer
            if ('refused' in result) {
              const code = result.refused
              const committed =
                result.cursor === undefined
                  ? { counted: true }
                  : { type: 'gate.refused', cursor: result.cursor }
              return c.json(
                Failure.make({
                  error: {
                    code,
                    message: 'Gate answer refused.',
                    ...(code.startsWith('digest_') && { field: 'digest' }),
                    committed,
                  },
                }),
                409,
              )
            }
            return c.json(
              GateReply.make({ ...result, ...(masking && { masking }) }),
            )
          }).pipe(
            Effect.provideService(Database, commit.database),
            Effect.provideService(TransactionClock, writes.clock),
            Effect.provideService(Admission, writes.admission),
            Effect.scoped,
            Effect.catchTag('NoAnswerError', () =>
              Effect.succeed(commit.noAnswer()),
            ),
          ),
        )
      },
    )
  }
  for (const [action, schema] of [
    ['accept-risk', AcceptRisk],
    ['retry', Retry],
    ['cancel', Recovery],
    ['move', Move],
    ['result', ManualResult],
    ['remove-payload', RemovePayload],
    ['raise', Raise],
  ] as const) {
    app.post(
      `/tasks/:id/${action}`,
      controlBody(limits.other),
      noQuery,
      async (c) => {
        const invalid = (field?: string) =>
          c.json(
            failure('invalid_input', 'Invalid recovery input.', field),
            422,
          )
        const decoded = Schema.decodeUnknownResult(schema)(c.var.body, {
          onExcessProperty: 'error',
        })
        if (Result.isFailure(decoded))
          return invalid(invalidField(decoded.failure.issue))
        if (!writes)
          return c.json(failure('unavailable', 'Writes unavailable.'), 503)
        const request = decoded.success
        const commit = trackCommit(database)
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const task = yield* findTask(commit.database, c.req.param('id'))
            if ('inspection' in request) {
              const { content, masking } = yield* writes.content.check(
                { note: request.note },
                request.keepPossibleSecrets,
              )
              const event = yield* readEvent(
                commit.database,
                task,
                request.inspection,
              )
              const receipt =
                event?.type === 'execution.inspected' &&
                event.run &&
                event.attempt &&
                (yield* acceptExecutionRisk({
                  run: event.run,
                  attempt: event.attempt,
                  cursor: request.inspection,
                  note: content.note ?? '',
                }).pipe(
                  Effect.provideService(RecoveryOwner, {
                    ...writes.user,
                    kind: 'user',
                  }),
                ))
              if (!receipt)
                return c.json(
                  failure(
                    'stale_inspection',
                    'Inspect recovery again. This inspection does not allow acceptance.',
                  ),
                  409,
                )
              return c.json(
                Recovered.make({ ...receipt, ...(masking && { masking }) }),
              )
            }
            const actor = { ...writes.user, kind: 'user' as const }
            if ('reason' in request) {
              const { content, masking } = yield* writes.content.check(
                { reason: request.reason },
                request.keepPossibleSecrets,
              )
              const reason = content.reason ?? ''
              if (
                !reason.trim() ||
                Buffer.byteLength(reason) > defaults.comment.textBytes
              )
                return invalid('reason')
              const report = yield* removePayload(
                task,
                request.cursor,
                reason,
                actor,
              )
              if (!report.removed)
                return report.code === 'already_removed'
                  ? c.json(
                      failure(
                        report.code,
                        'Payload already removed.',
                        'cursor',
                      ),
                      409,
                    )
                  : c.json(
                      failure(report.code, 'Event not found.', 'cursor'),
                      404,
                    )
              return c.json(
                Removal.make({
                  ...report,
                  cursor: report.head.cursor,
                  ...(masking && { masking }),
                }),
              )
            }
            if ('result' in request) {
              if (request.comment.includes('\0')) return invalid('comment')
              const { content, masking } = yield* writes.content.check(
                { result: request.result, comment: request.comment },
                request.keepPossibleSecrets,
              )
              const evidence = yield* handInResult({
                task,
                actor,
                stage: request.stage,
                result: content.result ?? null,
                comment: content.comment ?? '',
              })
              return c.json(
                ManualReceipt.make({
                  ...evidence,
                  ...(masking && { masking }),
                }),
              )
            }
            const { content, masking } = yield* writes.content.check(
              request.comment === undefined ? {} : { comment: request.comment },
              request.keepPossibleSecrets,
            )
            const input = {
              task,
              actor,
              writer: 'person' as const,
              comment: content.comment,
            }
            const evidence =
              'durationMs' in request
                ? yield* raiseBudget({
                    ...input,
                    durationMs: request.durationMs,
                  })
                : 'failure' in request
                  ? yield* retryTask({ ...input, failure: request.failure })
                  : 'stage' in request
                    ? yield* moveTask({ ...input, stage: request.stage })
                    : yield* cancelTask(input)
            return c.json(
              Schema.encodeSync(Recovered)({
                ...evidence,
                ...(masking && { masking }),
              }),
            )
          }).pipe(
            Effect.provideService(Database, commit.database),
            Effect.provideService(TransactionClock, writes.clock),
            Effect.provideService(Admission, writes.admission),
            Effect.scoped,
            Effect.result,
          ),
          { signal: c.req.raw.signal },
        )
        if (Result.isSuccess(result)) return result.success
        const error = result.failure
        switch (error._tag) {
          case 'CursorError':
            return readFailure(
              c,
              error,
              action === 'remove-payload' ? 'cursor' : 'inspection',
            )
          case 'NotFoundError':
            return c.json(failure('not_found', 'Task not found.'), 404)
          case 'ContentError':
            if (error.code === 'invalid_input')
              return invalid(
                action === 'accept-risk'
                  ? 'note'
                  : action === 'result'
                    ? 'result'
                    : action === 'remove-payload'
                      ? 'reason'
                      : 'comment',
              )
            return c.json(
              failure(error.code, error.message, error.field),
              error.status,
            )
          case 'TaskRefusedError':
            if (action === 'retry' && error.input === 'state')
              return c.json(
                failure(
                  'stale_retry',
                  'Inspect the task again. This failure no longer awaits retry.',
                ),
                409,
              )
            return error.input === 'state'
              ? c.json(
                  failure(
                    'invalid_state',
                    'Task state does not allow this change.',
                  ),
                  409,
                )
              : invalid(
                  error.input === 'duration' ? 'duration_ms' : error.input,
                )
          case 'NoAnswerError':
            return commit.noAnswer()
          default:
            return c.json(failure('internal', 'Internal API error.'), 500)
        }
      },
    )
  }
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
