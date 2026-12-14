import { get, type IncomingMessage } from 'node:http'
import { Effect, Schema } from 'effect'
import { defaults } from '../store/defaults.ts'
import { CurrentResult, Failure, Health, TaskDetail } from './contract.ts'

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
  const read = <A>(
    path: string,
    schema: Schema.Codec<A, unknown>,
    limit: number = defaults.inspection.replyBytes,
  ) =>
    Effect.gen(function* () {
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        return yield* new ConnectionError({
          message: 'Invalid local API port.',
        })
      // Why one promise: interruption must abort the body read too.
      let received = false
      const { status, body } = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await new Promise<IncomingMessage>(
            (resolve, reject) => {
              get(
                {
                  hostname: '127.0.0.1',
                  port,
                  path,
                  signal,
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
          return { status, body: JSON.parse(text) as unknown }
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
      if (status >= 400) {
        const { error } = yield* Schema.decodeUnknownEffect(Failure)(body).pipe(
          Effect.mapError(invalidReply),
        )
        return yield* new ApiError({ status, error })
      }
      return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
        Effect.mapError(invalidReply),
      )
    })
  const taskPath = (id: string) => `/tasks/${encodeURIComponent(id)}`
  return {
    health: read('/health', Health, defaults.health.replyBytes),
    task: (id: string) => read(taskPath(id), TaskDetail),
    result: (id: string, stage: string) =>
      read(
        `${taskPath(id)}/results/${encodeURIComponent(stage)}`,
        CurrentResult,
      ),
  }
}
