import { createHash } from 'node:crypto'
import { Effect, Exit, Stream } from 'effect'
import type { Handler } from 'hono'
import type { BlobStore } from '../runner/blobs.ts'
import type { Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { findTask } from '../store/task.ts'
import { readFileVersions } from '../store/thread.ts'
import { Failure, FileHeaders, fileTag } from './contract.ts'

export interface FileStore {
  readonly database: Statements
  readonly blobs: BlobStore
}

function refused(status: number, code: string, message: string) {
  return Response.json(Failure.make({ error: { code, message } }), { status })
}

const unavailable = () => refused(503, 'file_unavailable', 'File unavailable.')

const attachment = Effect.fnUntraced(function* (
  database: Statements,
  task: string,
  cursor: string,
) {
  const file = (yield* readFileVersions(database, task, [cursor])).get(cursor)
  if (!file)
    return yield* Effect.fail(refused(404, 'file_not_found', 'File not found.'))
  if (file === 'removed')
    return yield* Effect.fail(refused(410, 'file_removed', 'File removed.'))
  return file
})

export function downloads({ database, blobs }: FileStore): Handler {
  let active = 0
  return (c) => {
    // Hono dispatches HEAD to GET and drops the body without consuming it.
    if (c.req.method === 'HEAD') return c.body(null, 405, { Allow: 'GET' })
    const { id, cursor } = c.req.param()
    if (
      !id ||
      !cursor ||
      !/^e[1-9a-z][0-9a-z]{0,10}\.[0-9a-f]{8}$/.test(cursor)
    )
      return c.json(
        Failure.make({
          error: {
            code: 'invalid_cursor',
            field: 'cursor',
            message: 'Malformed file cursor.',
          },
        }),
        400,
      )
    if (active >= defaults.downloads.concurrent) {
      c.header('Retry-After', '1')
      return c.json(
        Failure.make({
          error: { code: 'capacity_exceeded', message: 'Too many downloads.' },
        }),
        503,
      )
    }
    active++
    const reply = Promise.withResolvers<Response>()
    const transfer = Effect.gen(function* () {
      const task = yield* findTask(database, id)
      const check = attachment(database, task, cursor)
      const { size, digest } = yield* check
      const source = yield* blobs.read(task, digest)
      if (!source) return yield* Effect.fail(unavailable())
      const headers = FileHeaders.make({
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'content-disposition': 'attachment',
        'cache-control': 'private, no-store',
        'content-security-policy': 'sandbox',
        'x-content-type-options': 'nosniff',
        'content-digest': `sha-256=:${Buffer.from(digest, 'hex').toString('base64')}:`,
        etag: fileTag(task, cursor, digest),
      })
      let controller: TransformStreamDefaultController<Uint8Array>
      const body = new TransformStream<Uint8Array, Uint8Array>({
        start(stream) {
          controller = stream
        },
      })
      const writer = body.writable.getWriter()
      const response = new Response(body.readable, { headers })
      const hash = createHash('sha256')
      let length = 0
      let last: Uint8Array | undefined
      const corrupt = () =>
        Effect.fail(
          refused(500, 'file_integrity_error', 'File failed verification.'),
        )
      const send = (part: Uint8Array) =>
        Effect.tryPromise({
          try: () => writer.write(part),
          catch: unavailable,
        })
      // A cancelled reader can leave the request signal live while storage stalls.
      const closed = Effect.tryPromise(() => writer.closed)
      const watch = Effect.forever(
        Effect.sleep(defaults.downloads.removalCheckMs).pipe(
          Effect.andThen(check),
        ),
      )
      const pump = Effect.gen(function* () {
        yield* Stream.runForEach(source, (part) => {
          length += part.byteLength
          if (length > size) return corrupt()
          hash.update(part)
          // Why withhold the last chunk: Content-Length ends the HTTP reply even if storage has more bytes.
          if (length === size) {
            if (part.byteLength) last = part
            return Effect.void
          }
          reply.resolve(response)
          return send(part)
        })
        if (length !== size || hash.digest('hex') !== digest)
          return yield* corrupt()
        yield* check
        reply.resolve(response)
        if (last) yield* send(last)
        yield* Effect.tryPromise(() => writer.close())
      })
      yield* pump.pipe(
        Effect.raceFirst(closed),
        Effect.raceFirst(watch),
        Effect.onError(() =>
          Effect.sync(() =>
            controller.error(new Error('Download interrupted.')),
          ),
        ),
      )
    }).pipe(
      Effect.scoped,
      Effect.catch((error) => {
        if (error instanceof Response) return Effect.succeed(error)
        if (error._tag === 'NotFoundError')
          return Effect.succeed(refused(404, 'not_found', 'Task not found.'))
        return Effect.succeed(unavailable())
      }),
    )
    Effect.runPromiseExit(transfer, { signal: c.req.raw.signal }).then(
      (exit) => {
        active--
        if (Exit.isFailure(exit))
          reply.resolve(refused(500, 'internal', 'Internal API error.'))
        else if (exit.value) reply.resolve(exit.value)
      },
    )
    return reply.promise
  }
}
