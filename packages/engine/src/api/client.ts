import { createHash } from 'node:crypto'
import { type IncomingMessage, request } from 'node:http'
import { Effect, Option, Schema, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { Actor } from '../store/event.ts'
import { eventTypeOf } from '../store/event-types.ts'
import { isId } from '../store/ids.ts'
import {
  CurrentResult,
  Evidence,
  Failure,
  FileHeaders,
  fileTag,
  Health,
  Observation,
  Page,
  type PageQuery,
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

const disconnected = () =>
  new ConnectionError({ message: 'Live connection closed.' })

function known(event: typeof Evidence.Type) {
  if (eventTypeOf(event.type)?.v !== event.v) return []
  return [
    Schema.is(Actor.fields.kind)(event.actor.kind)
      ? event
      : { ...event, actor: { ...event.actor, kind: 'unknown' } },
  ]
}

// Decode only complete frames. A disconnect may even split a UTF-8 character.
async function* frames(response: IncomingMessage) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let parts: Buffer[] = []
  let bytes = 0
  let line = 0
  for await (const chunk of response) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline + 1
      const part: Buffer = chunk.subarray(start, end)
      bytes += part.length
      if (bytes > defaults.thread.replyBytes) throw invalidReply()
      parts.push(part)
      line += part.length
      start = end
      if (newline < 0) break
      const blank =
        line === 1 ||
        (line === 2 &&
          (part.length === 2 ? part[0] : parts.at(-2)?.at(-1)) === 13)
      line = 0
      if (!blank) continue
      let text: string
      try {
        text = decoder
          .decode(Buffer.concat(parts, bytes))
          .replaceAll('\r\n', '\n')
      } catch {
        throw invalidReply()
      }
      parts = []
      bytes = 0
      if (/^:[^\n]*\n\n$/.test(text)) continue
      if (text === 'event: end\ndata: {}\n\n') return
      const match = /^id: ([^\n]+)\ndata: ([^\n]+)\n\n$/.exec(text)
      if (!match?.[2]) throw invalidReply()
      let event: typeof Evidence.Type
      try {
        event = Schema.decodeUnknownSync(Evidence)(JSON.parse(match[2]))
      } catch {
        throw invalidReply()
      }
      if (event.cursor !== match[1]) throw invalidReply()
      yield event
    }
  }
  throw disconnected()
}

export function apiClient(port: number, token: string) {
  const exchange = Effect.fnUntraced(function* (
    path: string,
    format: 'json' | 'file' | 'text' | 'live',
    limit: number,
    input?: typeof Verify.Type,
    waitMs = 0,
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return yield* new ConnectionError({ message: 'Invalid local API port.' })
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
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
                signal: AbortSignal.any([signal, controller.signal]),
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
        if (status === 200 && format === 'file') return { response } as const
        const media = response.headers['content-type']
          ?.split(';')[0]
          ?.trim()
          .toLowerCase()
        if (format === 'live') {
          if (status === 502 || status === 503 || status === 504)
            throw disconnected()
          if (
            status === 200 &&
            media === 'text/event-stream' &&
            !response.headers['content-encoding']
          )
            return { response } as const
        }
        if (
          media !==
            (status === 200 && format === 'text'
              ? 'text/plain'
              : 'application/json') ||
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
        } as const
      },
      catch: (cause) =>
        cause instanceof ConnectionError
          ? cause
          : received
            ? invalidReply()
            : new ConnectionError({ message: 'Cannot reach the local API.' }),
    })
    const reply = yield* input
      ? receive
      : receive.pipe(
          Effect.timeoutOrElse({
            duration: defaults.health.timeoutMs + waitMs,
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
    input?: typeof Verify.Type,
    waitMs = 0,
  ) {
    const { body } = yield* Effect.scoped(
      exchange(path, 'json', limit, input, waitMs),
    )
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(invalidReply),
    )
  })
  const wait = Effect.fnUntraced(function* (task: string, timeout?: number) {
    const deadline = performance.now() + (timeout ?? Infinity)
    let remaining = timeout ?? Infinity
    for (;;) {
      const ms = Math.min(remaining, defaults.live.waitMs)
      const value = yield* read(
        `${taskPath(task)}/wait?timeout=${ms}`,
        Observation,
        defaults.inspection.replyBytes,
        undefined,
        ms,
      )
      if ((value.state === 'waiting') !== !!value.waitsFor)
        return yield* invalidReply()
      remaining = Math.ceil(deadline - performance.now())
      if (
        remaining <= 0 ||
        (value.state !== 'open' && value.state !== 'blocked')
      )
        return value
    }
  })
  const verify = (task: string, head?: (typeof Verify.Type)['head']) =>
    read(
      `${taskPath(task)}/verify`,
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
      `${taskPath(task)}/events?${query}`,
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
        return [
          page.events.flatMap(known),
          page.hasMore ? Option.fromNullishOr(page.nextCursor) : Option.none(),
        ] as const
      }),
    )
  const follow = (task: string, initial?: string) =>
    Stream.suspend(() => {
      let after = initial
      let delay: number = defaults.live.reconnectMs
      const connect = Effect.gen(function* () {
        const query = after === undefined ? '' : `?after=${segment(after)}`
        const { response } = yield* exchange(
          `${taskPath(task)}/events/stream${query}`,
          'live',
          defaults.health.replyBytes,
        )
        if (!response) return yield* invalidReply()
        const source = frames(response)
        return Stream.fromEffectRepeat(
          Effect.gen(function* () {
            const next = yield* Effect.tryPromise({
              try: () => source.next(),
              catch: (error) =>
                error instanceof ProtocolError ? error : disconnected(),
            })
            if (next.done) return null
            const event = next.value
            if (
              event.cursor === after ||
              (!task.includes('#') && event.task !== task)
            )
              return yield* invalidReply()
            after = event.cursor
            delay = defaults.live.reconnectMs
            return event
          }),
        )
      })
      return Stream.unwrap(connect).pipe(
        Stream.catchTag('ConnectionError', () => {
          const sleep = Effect.sleep(delay)
          delay = Math.min(delay * 2, defaults.live.maxReconnectMs)
          return Stream.drain(Stream.fromEffect(sleep))
        }),
        Stream.forever,
        Stream.takeWhile((event) => event !== null),
        Stream.map(known),
        Stream.flattenIterable,
      )
    })
  const event = Effect.fnUntraced(function* (task: string, cursor: string) {
    const evidence = yield* read(
      `${taskPath(task)}/events/${segment(cursor)}`,
      Evidence,
      defaults.thread.replyBytes,
    )
    if (evidence.cursor !== cursor) return yield* invalidReply()
    return evidence
  })
  const content = Effect.fnUntraced(function* (task: string, digest: string) {
    const { body } = yield* Effect.scoped(
      exchange(
        `${taskPath(task)}/contents/${segment(digest)}`,
        'text',
        defaults.content.bytes,
      ),
    )
    if (typeof body !== 'string') return yield* invalidReply()
    return body
  })
  return {
    health: read('/health', Health, defaults.health.replyBytes),
    task: (id: string) =>
      read(taskPath(id), TaskDetail, defaults.inspection.replyBytes),
    result: (id: string, stage: string) =>
      read(
        `${taskPath(id)}/results/${segment(stage)}`,
        CurrentResult,
        defaults.inspection.replyBytes,
      ),
    verify,
    wait,
    download,
    events,
    history,
    follow,
    event,
    content,
  }
}
