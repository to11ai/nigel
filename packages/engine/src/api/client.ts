import { createHash } from 'node:crypto'
import { type IncomingMessage, request } from 'node:http'
import { Effect, Schema, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { isId } from '../store/ids.ts'
import {
  CurrentResult,
  Failure,
  FileHeaders,
  fileTag,
  Health,
  Raise,
  Recovered,
  Recovery,
  TaskDetail,
  Verdict,
  type Verify,
} from './contract.ts'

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

export class OutcomeUnknownError extends Schema.TaggedError<OutcomeUnknownError>()(
  'OutcomeUnknownError',
  { message: Schema.String },
) {}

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
  const exchange = Effect.fnUntraced(function* (
    path: string,
    format: 'json' | 'file',
    limit: number,
    input?: unknown,
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return yield* new ConnectionError({ message: 'Invalid local API port.' })
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
    let received = false
    let connected = false
    const receive = Effect.tryPromise({
      try: async (signal) => {
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            request(
              {
                hostname: '127.0.0.1',
                port,
                path,
                method: input !== undefined ? 'POST' : 'GET',
                signal: AbortSignal.any([signal, controller.signal]),
                // Why a private connection: the global agent can use an environment proxy.
                agent: false,
                headers: {
                  Authorization: `Bearer ${token}`,
                  ...(input !== undefined && {
                    'Content-Type': 'application/json',
                  }),
                },
              },
              resolve,
            )
              .once('socket', (socket) =>
                socket.once('connect', () => {
                  connected = true
                }),
              )
              .on('error', reject)
              .end(JSON.stringify(input))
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
          Number(response.headers['content-length']) > limit ||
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
          if (bytes > limit) throw invalidReply()
          chunks.push(chunk)
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          Buffer.concat(chunks, bytes),
        )
        return { status, body: JSON.parse(text) as unknown } as const
      },
      catch: () =>
        received || (connected && input !== undefined)
          ? invalidReply()
          : new ConnectionError({ message: 'Cannot reach the local API.' }),
    })
    const reply = yield* input !== undefined
      ? receive
      : receive.pipe(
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
  const segment = (text: string) => encodeURIComponent(text.toWellFormed())
  const taskPath = (id: string) => `/tasks/${segment(id)}`

  const download = Effect.fnUntraced(function* (
    reference: string,
    cursor: string,
  ) {
    const { response } = yield* exchange(
      `${taskPath(reference)}/files/${segment(cursor)}`,
      'file',
      defaults.health.replyBytes,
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
  const read = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    limit: number,
    input?: unknown,
  ) {
    const { body } = yield* Effect.scoped(exchange(path, 'json', limit, input))
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(invalidReply),
    )
  })
  const write = <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    limit: number,
    input: unknown,
  ) =>
    read(path, schema, limit, input).pipe(
      Effect.mapError((error) =>
        error._tag === 'ConnectionError' ||
        (error._tag === 'ApiError' && error.error.code !== 'outcome_unknown')
          ? error
          : new OutcomeUnknownError({
              message: 'The change may have committed.',
            }),
      ),
    )
  const recover = (
    id: string,
    action: 'raise' | 'retry' | 'cancel',
    input: unknown,
  ) =>
    write(
      `${taskPath(id)}/${action}`,
      Recovered,
      defaults.health.replyBytes,
      input,
    ).pipe(
      Effect.timeoutOrElse({
        duration: defaults.health.timeoutMs,
        orElse: () =>
          Effect.fail(
            new OutcomeUnknownError({
              message: 'Recovery timed out. The change may have committed.',
            }),
          ),
      }),
    )
  const verify = (task: string, head?: (typeof Verify.Type)['head']) =>
    read(
      `${taskPath(task)}/verify`,
      Verdict,
      defaults.verificationReplyBytes,
      head ? { head: { cursor: head.cursor, hash: head.hash } } : {},
    )
  return {
    health: read('/health', Health, defaults.health.replyBytes),
    raise: (id: string, input: typeof Raise.Type) =>
      recover(id, 'raise', Schema.encodeSync(Raise)(input)),
    retry: (id: string, input: typeof Recovery.Type = {}) =>
      recover(id, 'retry', Schema.encodeSync(Recovery)(input)),
    cancel: (id: string, input: typeof Recovery.Type = {}) =>
      recover(id, 'cancel', Schema.encodeSync(Recovery)(input)),
    task: (id: string) =>
      read(taskPath(id), TaskDetail, defaults.inspection.replyBytes),
    result: (id: string, stage: string) =>
      read(
        `${taskPath(id)}/results/${segment(stage)}`,
        CurrentResult,
        defaults.inspection.replyBytes,
      ),
    verify,
    download,
  }
}
