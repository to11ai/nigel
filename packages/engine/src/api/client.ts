import { createHash } from 'node:crypto'
import { get, type IncomingMessage } from 'node:http'
import { Effect, Schema, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { isId } from '../store/ids.ts'
import { Failure, FileHeaders, fileTag, Health } from './contract.ts'

export class IntegrityError extends Schema.TaggedError<IntegrityError>()(
  'IntegrityError',
  {
    message: Schema.String,
  },
) {}

export class ApiError extends Schema.TaggedError<ApiError>()('ApiError', {
  status: Schema.Int,
  error: Failure.fields.error,
}) {}

export class ConnectionError extends Schema.TaggedError<ConnectionError>()(
  'ConnectionError',
  {
    message: Schema.String,
  },
) {}

export class ProtocolError extends Schema.TaggedError<ProtocolError>()(
  'ProtocolError',
  {
    message: Schema.String,
  },
) {}

const invalidReply = () =>
  new ProtocolError({ message: 'Invalid local API reply.' })

export function apiClient(port: number, token: string) {
  const request = Effect.fnUntraced(function* (
    path: string,
    format: 'json' | 'file',
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return yield* new ConnectionError({ message: 'Invalid local API port.' })
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
    let received = false
    const reply = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            get(
              {
                hostname: '127.0.0.1',
                port,
                path,
                signal: AbortSignal.any([signal, controller.signal]),
                // Why a private connection: the global agent can use an environment proxy.
                agent: false,
                headers: { Authorization: `Bearer ${token}` },
              },
              resolve,
            ).on('error', reject)
          },
        )
        received = true
        const status = response.statusCode
        if (status === 200 && format === 'file') return { response } as const
        const media = response.headers['content-type']
          ?.split(';')[0]
          ?.trim()
          .toLowerCase()
        if (
          media !== 'application/json' ||
          Number(response.headers['content-length']) >
            defaults.health.replyBytes ||
          status === undefined ||
          (status !== 200 && (status < 400 || status > 599))
        ) {
          response.destroy()
          throw invalidReply()
        }
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of response) {
          bytes += chunk.length
          if (bytes > defaults.health.replyBytes) throw invalidReply()
          chunks.push(chunk)
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          Buffer.concat(chunks, bytes),
        )
        return { status, body: JSON.parse(text) as unknown } as const
      },
      catch: () =>
        received
          ? invalidReply()
          : new ConnectionError({ message: 'Cannot reach the local API.' }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: defaults.health.timeoutMs,
        orElse: () =>
          Effect.fail(
            received
              ? invalidReply()
              : new ConnectionError({
                  message: 'Local API did not answer in time.',
                }),
          ),
      }),
    )
    if (reply.response) return reply
    const { status, body } = reply
    if (status >= 400) {
      const { error } = yield* Schema.decodeUnknownEffect(Failure)(body).pipe(
        Effect.mapError(invalidReply),
      )
      return yield* new ApiError({ status, error })
    }
    return reply
  })
  const health = Effect.scoped(
    Effect.gen(function* () {
      const { body } = yield* request('/health', 'json')
      return yield* Schema.decodeUnknownEffect(Health)(body).pipe(
        Effect.mapError(invalidReply),
      )
    }),
  )

  const download = Effect.fnUntraced(function* (
    reference: string,
    cursor: string,
  ) {
    const { response } = yield* request(
      `/tasks/${encodeURIComponent(reference)}/files/${encodeURIComponent(cursor)}`,
      'file',
    )
    if (!response) return yield* invalidReply()
    const headers = response.headers
    if (headers['content-encoding'] || !Schema.is(FileHeaders)(headers)) {
      response.destroy()
      return yield* invalidReply()
    }
    const size = Number(headers['content-length'])
    const digest = Buffer.from(
      headers['content-digest'].slice(9, -1),
      'base64',
    ).toString('hex')
    const etag = headers.etag
    const task = reference.includes('#')
      ? etag.slice(1, etag.indexOf(':'))
      : reference
    if (
      !Number.isSafeInteger(size) ||
      (reference.includes('#') && !isId('tsk', task)) ||
      etag !== fileTag(task, cursor, digest)
    ) {
      response.destroy()
      return yield* invalidReply()
    }
    const mismatch = () =>
      new IntegrityError({ message: 'File length or digest did not match.' })
    const bytes = Stream.suspend(() => {
      const hash = createHash('sha256')
      let length = 0
      return Stream.fromAsyncIterable<Uint8Array, IntegrityError>(
        response,
        mismatch,
      ).pipe(
        Stream.map((part) => {
          length += part.byteLength
          hash.update(part)
          return part
        }),
        Stream.onEnd(
          Effect.suspend(() =>
            length === size && hash.digest('hex') === digest
              ? Effect.void
              : Effect.fail(mismatch()),
          ),
        ),
        Stream.ensuring(
          Effect.sync(() => {
            response.destroy()
          }),
        ),
      )
    })
    return { task, cursor, size, digest, etag, bytes } as const
  })
  return { health, download }
}
