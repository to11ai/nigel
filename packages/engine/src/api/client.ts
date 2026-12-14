import { type IncomingMessage, request } from 'node:http'
import { Effect, Option, Schema, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { Actor } from '../store/event.ts'
import { eventTypeOf } from '../store/event-types.ts'
import {
  Evidence,
  Failure,
  Health,
  Page,
  type PageQuery,
  Verdict,
  type Verify,
} from './contract.ts'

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
  const read = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    limit: number,
    input?: typeof Verify.Type,
    mediaType = 'application/json',
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return yield* new ConnectionError({ message: 'Invalid local API port.' })
    // Why one promise: interruption must abort the body read too.
    let received = false
    const receive = Effect.tryPromise({
      try: async (signal) => {
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            request(
              {
                hostname: '127.0.0.1',
                port,
                path,
                method: input ? 'POST' : 'GET',
                signal,
                // Why a private connection: the global agent can use an environment proxy.
                agent: false,
                headers: {
                  Authorization: `Bearer ${token}`,
                  ...(input && { 'Content-Type': 'application/json' }),
                },
              },
              resolve,
            )
              .on('error', reject)
              .end(JSON.stringify(input))
          },
        )
        received = true
        const status = response.statusCode
        const media = response.headers['content-type']
          ?.split(';')[0]
          ?.trim()
          .toLowerCase()
        if (
          media !== (status === 200 ? mediaType : 'application/json') ||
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
        const text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: media === 'text/plain',
        }).decode(Buffer.concat(chunks, bytes))
        return {
          status,
          body: media === 'text/plain' ? text : (JSON.parse(text) as unknown),
        }
      },
      catch: () =>
        received
          ? invalidReply()
          : new ConnectionError({ message: 'Cannot reach the local API.' }),
    })
    const { status, body } = yield* path !== '/health'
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
  const segment = (value: string) => encodeURIComponent(value.toWellFormed())
  const verify = (task: string, head?: (typeof Verify.Type)['head']) =>
    read(
      `/tasks/${segment(task)}/verify`,
      Verdict,
      defaults.verificationReplyBytes,
      head ? { head: { cursor: head.cursor, hash: head.hash } } : {},
    )
  const events = Effect.fnUntraced(function* (
    task: string,
    options: typeof PageQuery.Type = {},
  ) {
    const query = new URLSearchParams()
    if (options.after !== undefined) query.set('after', options.after)
    if (options.class !== undefined) query.set('class', options.class)
    const page = yield* read(
      `/tasks/${segment(task)}/events?${query}`,
      Page,
      defaults.thread.replyBytes,
    )
    const next = page.events.at(-1)?.cursor
    if (
      page.nextCursor !== (next ?? options.after ?? null) ||
      (page.hasMore && (!next || next === options.after)) ||
      page.events.length > defaults.thread.page
    )
      return yield* invalidReply()
    return page
  })
  const history = (task: string, options: typeof PageQuery.Type = {}) =>
    Stream.paginate(
      options.after,
      Effect.fnUntraced(function* (after: string | undefined) {
        const page = yield* events(task, { ...options, after })
        const known = page.events
          .filter((event) => eventTypeOf(event.type)?.v === event.v)
          .map((event) =>
            Schema.is(Actor.fields.kind)(event.actor.kind)
              ? event
              : { ...event, actor: { ...event.actor, kind: 'unknown' } },
          )
        return [
          known,
          page.hasMore ? Option.fromNullishOr(page.nextCursor) : Option.none(),
        ] as const
      }),
    )
  const event = Effect.fnUntraced(function* (task: string, cursor: string) {
    const evidence = yield* read(
      `/tasks/${segment(task)}/events/${segment(cursor)}`,
      Evidence,
      defaults.thread.replyBytes,
    )
    if (evidence.cursor !== cursor) return yield* invalidReply()
    return evidence
  })
  const content = (task: string, digest: string) =>
    read(
      `/tasks/${segment(task)}/contents/${segment(digest)}`,
      Schema.String,
      defaults.content.bytes,
      undefined,
      'text/plain',
    )
  return {
    health: read('/health', Health, defaults.health.replyBytes),
    verify,
    events,
    history,
    event,
    content,
  }
}
