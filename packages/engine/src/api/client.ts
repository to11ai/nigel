import { createHash } from 'node:crypto'
import { type IncomingMessage, request } from 'node:http'
import { Readable } from 'node:stream'
import { Effect, Option, Schema, Stream } from 'effect'
import { gateDigest } from '../engine/digest.ts'
import type { TaskFilters } from '../engine/inspection.ts'
import { defaults } from '../store/defaults.ts'
import { Actor } from '../store/event.ts'
import { eventTypeOf } from '../store/event-types.ts'
import { isId } from '../store/ids.ts'
import {
  AcceptRisk,
  ActivityPage,
  type ActivityQuery,
  Applied,
  Apply,
  Closure,
  Comment,
  ConditionReads,
  type CreateTask,
  Creation,
  CurrentResult,
  Decision,
  EventEnvelope,
  Evidence,
  ExecutionRecovery,
  Failure,
  FileHeaders,
  fileTag,
  GateReply,
  Health,
  LateComment,
  ManualReceipt,
  ManualResult,
  Move,
  Observation,
  Opening,
  Page,
  type PageQuery,
  Raise,
  Recovered,
  Recovery,
  Redirect,
  Removal,
  RemovePayload,
  Retry,
  Signal,
  Steering,
  SteeringText,
  TaskDetail,
  TaskList,
  uploadType,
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
      let event: typeof EventEnvelope.Type
      try {
        event = Schema.decodeUnknownSync(EventEnvelope)(JSON.parse(match[2]))
      } catch {
        throw invalidReply()
      }
      if (!event.type || event.cursor !== match[1]) throw invalidReply()
      yield event
    }
  }
  throw disconnected()
}

export class OutcomeUnknownError extends Schema.TaggedError<OutcomeUnknownError>()(
  'OutcomeUnknownError',
  { message: Schema.String },
) {}

export interface InputFile {
  path: string
  size: number
  bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>
}
type Post = {
  input: unknown
  onSend?: () => void
  upload?: { files: readonly InputFile[]; failed: boolean } | undefined
}

async function* uploadBody(metadata: string, files: readonly InputFile[]) {
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32BE(Buffer.byteLength(metadata))
  yield prefix
  yield Buffer.from(metadata)
  for (const file of files) {
    let left = file.size
    for await (const chunk of file.bytes) {
      left -= chunk.length
      if (left < 0) throw new Error('Input grew during upload.')
      yield chunk
    }
    if (left) throw new Error('Incomplete input file.')
  }
}

export function apiClient(port: number, token: string) {
  const exchange = Effect.fnUntraced(function* (
    path: string,
    format: 'json' | 'file' | 'text' | 'live',
    limit: number,
    post?: Post,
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
        const upload = post?.upload
        const files = upload?.files
        const body = JSON.stringify(
          files
            ? {
                task: post?.input,
                files: files.map(({ path, size }) => ({ path, size })),
              }
            : post?.input,
        )
        const onSend = post?.onSend
        const waitForContinue = onSend !== undefined && body !== undefined
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            const req = request(
              {
                hostname: '127.0.0.1',
                port,
                path,
                method: post ? 'POST' : 'GET',
                signal: AbortSignal.any([signal, controller.signal]),
                // Why a private connection: the global agent can use an environment proxy.
                agent: false,
                headers: {
                  Authorization: `Bearer ${token}`,
                  ...(files
                    ? { 'Content-Type': uploadType }
                    : body !== undefined && {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body),
                      }),
                  ...(waitForContinue && { Expect: '100-continue' }),
                },
              },
              (response) => {
                received = true
                resolve(response)
              },
            ).on('error', reject)
            // Why mark before sending: the socket can fail before Node emits finish.
            if (waitForContinue) {
              req.once('continue', () => {
                onSend()
                if (!upload) return req.end(body)
                // A pipeline would destroy the socket on source failure, even
                // while the client is still reading a definitive refusal.
                const source = Readable.from(uploadBody(body, upload.files), {
                  objectMode: false,
                })
                source.once('error', (error) => {
                  if (received || req.destroyed || req.writableEnded) return
                  // Why definitive: the server requires the final HTTP chunk before commit.
                  upload.failed = true
                  req.destroy(error)
                })
                req.once('response', () => {
                  source.unpipe(req)
                  source.destroy()
                })
                req.once('close', () => source.destroy())
                source.pipe(req)
              })
              req.flushHeaders()
            } else {
              if (onSend)
                req.once('socket', (socket) => socket.once('connect', onSend))
              req.end(body)
            }
          },
        )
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
          (status !== 200 &&
            !(post?.onSend && status === 201) &&
            (status < 400 || status > 599))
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
    const reply = yield* post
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
    post?: Post,
    waitMs = 0,
  ) {
    const { body } = yield* Effect.scoped(
      exchange(path, 'json', limit, post, waitMs),
    )
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(invalidReply),
    )
  })
  const wait = Effect.fnUntraced(function* (
    reference: string,
    timeout?: number,
  ) {
    const deadline = performance.now() + (timeout ?? Infinity)
    let remaining = timeout ?? Infinity
    let task = reference
    for (;;) {
      const ms = Math.min(remaining, defaults.live.waitMs)
      const value = yield* read(
        `${taskPath(task)}/wait?timeout=${ms}`,
        Observation,
        defaults.inspection.replyBytes,
        undefined,
        ms,
      )
      if (
        (value.state === 'waiting') !== !!value.waitsFor ||
        (task.includes('#')
          ? !isId('tsk', value.head.task)
          : value.head.task !== task)
      )
        return yield* invalidReply()
      task = value.head.task
      remaining = Math.ceil(deadline - performance.now())
      if (
        remaining <= 0 ||
        (value.state !== 'open' && value.state !== 'blocked')
      )
        return value
    }
  })
  const write = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    limit: number,
    input: unknown,
    onDispatch?: () => void,
    upload?: Post['upload'],
  ) {
    let started = false
    const onSend = () => {
      started = true
      onDispatch?.()
    }
    const result = yield* read(path, schema, limit, {
      input,
      onSend,
      upload,
    }).pipe(
      Effect.mapError((error) =>
        started &&
        (error._tag !== 'ApiError' || error.error.code === 'outcome_unknown')
          ? new OutcomeUnknownError({
              message: 'The change may have committed.',
            })
          : error,
      ),
    )
    if (!started) return yield* invalidReply()
    return result
  })
  const recoveryTimeout = Effect.timeoutOrElse({
    duration: defaults.health.timeoutMs,
    orElse: () =>
      Effect.fail(
        new OutcomeUnknownError({
          message: 'Recovery timed out. The change may have committed.',
        }),
      ),
  })
  const recover = (
    id: string,
    action: 'raise' | 'retry' | 'cancel' | 'accept-risk' | 'move',
    input: unknown,
    onDispatch?: () => void,
  ) =>
    write(
      `${taskPath(id)}/${action}`,
      Recovered,
      defaults.health.replyBytes,
      input,
      onDispatch,
    ).pipe(recoveryTimeout)
  const question = (
    task: string,
    number: number,
    action: 'answer' | 'skip',
    input?: typeof SteeringText.Encoded,
    onDispatch?: () => void,
  ) =>
    write(
      `${taskPath(task)}/questions/${number}/${action}`,
      Steering,
      defaults.health.replyBytes,
      input,
      onDispatch,
    ).pipe(
      Effect.mapError((error) => {
        if (error._tag !== 'ApiError' || error.error.code !== 'not_open')
          return error
        const { details, committed } = error.error
        if (
          error.status !== 409 ||
          !Schema.is(Closure)(details) ||
          (action === 'answer'
            ? !Schema.is(LateComment)(committed)
            : committed !== undefined)
        )
          return new OutcomeUnknownError({
            message: 'The change may have committed.',
          })
        return error
      }),
    )
  const gatePath = (id: string, name: string) =>
    `${taskPath(id)}/gates/${segment(name)}`
  const gate = Effect.fnUntraced(function* (id: string, name: string) {
    const opening = yield* read(
      gatePath(id, name),
      Opening,
      defaults.inspection.replyBytes,
    )
    const mismatch = () =>
      new IntegrityError({ message: 'Gate opening does not match.' })
    if (
      opening.gate !== name ||
      (id.includes('#') ? !isId('tsk', opening.task) : opening.task !== id)
    )
      return yield* mismatch()
    if (opening.salt !== undefined) {
      const digest = yield* gateDigest({ ...opening, salt: opening.salt }).pipe(
        Effect.mapError(mismatch),
      )
      if (digest !== opening.digest) return yield* mismatch()
    }
    return opening
  })
  const verify = (task: string, head?: (typeof Verify.Type)['head']) =>
    read(`${taskPath(task)}/verify`, Verdict, defaults.verificationReplyBytes, {
      input: head ? { head: { cursor: head.cursor, hash: head.hash } } : {},
    })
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
  const activity = Effect.fnUntraced(function* (
    task: string,
    options: typeof ActivityQuery.Type,
  ) {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(options))
      if (value !== undefined) query.set(key, String(value))
    const page = yield* read(
      `${taskPath(task)}/events?${query}`,
      ActivityPage,
      defaults.thread.replyBytes,
    )
    const next = page.events.at(-1)?.cursor
    if (task.includes('#') ? !isId('tsk', page.task) : page.task !== task)
      return yield* invalidReply()
    const seen = new Set([options.after])
    for (const event of page.events) {
      if (!event.type || event.task !== page.task || seen.has(event.cursor))
        return yield* invalidReply()
      seen.add(event.cursor)
    }
    if (
      page.nextCursor !== (next ?? options.after ?? null) ||
      (page.hasMore && !next) ||
      (options.through !== undefined && options.through !== page.through) ||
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
  const followEvidence = (
    reference: string,
    initial?: string,
    connection?: (connected: boolean) => void,
  ) =>
    Stream.suspend(() => {
      let task = reference
      let after = initial
      let lost = false
      let delay: number = defaults.live.reconnectMs
      const connect = Effect.gen(function* () {
        const query = after === undefined ? '' : `?after=${segment(after)}`
        const { response } = yield* exchange(
          `${taskPath(task)}/events/stream${query}`,
          'live',
          defaults.health.replyBytes,
        )
        if (!response) return yield* invalidReply()
        if (lost) connection?.(true)
        lost = false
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
            task = event.task
            delay = defaults.live.reconnectMs
            return event
          }),
        )
      })
      return Stream.unwrap(connect).pipe(
        Stream.catchTag('ConnectionError', () => {
          if (!lost) connection?.(false)
          lost = true
          const sleep = Effect.sleep(delay)
          delay = Math.min(delay * 2, defaults.live.maxReconnectMs)
          return Stream.drain(Stream.fromEffect(sleep))
        }),
        Stream.forever,
        Stream.takeWhile((event) => event !== null),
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
    acceptRisk: (
      id: string,
      input: typeof AcceptRisk.Type,
      onDispatch?: () => void,
    ) =>
      recover(
        id,
        'accept-risk',
        Schema.encodeSync(AcceptRisk)(input),
        onDispatch,
      ),
    raise: (id: string, input: typeof Raise.Type, onDispatch?: () => void) =>
      recover(id, 'raise', Schema.encodeSync(Raise)(input), onDispatch),
    move: (id: string, input: typeof Move.Type, onDispatch?: () => void) =>
      recover(id, 'move', Schema.encodeSync(Move)(input), onDispatch),
    handInResult: (
      id: string,
      input: typeof ManualResult.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${taskPath(id)}/result`,
        ManualReceipt,
        defaults.health.replyBytes,
        Schema.encodeSync(ManualResult)(input),
        onDispatch,
      ).pipe(recoveryTimeout),
    removePayload: (
      id: string,
      input: typeof RemovePayload.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${taskPath(id)}/remove-payload`,
        Removal,
        defaults.inspection.replyBytes,
        Schema.encodeSync(RemovePayload)(input),
        onDispatch,
      ),
    retry: (id: string, input: typeof Retry.Type, onDispatch?: () => void) =>
      recover(id, 'retry', Schema.encodeSync(Retry)(input), onDispatch),
    cancel: (
      id: string,
      input: typeof Recovery.Type = {},
      onDispatch?: () => void,
    ) => recover(id, 'cancel', Schema.encodeSync(Recovery)(input), onDispatch),
    answer: (
      task: string,
      number: number,
      input: typeof SteeringText.Type,
      onDispatch?: () => void,
    ) =>
      question(
        task,
        number,
        'answer',
        Schema.encodeSync(SteeringText)(input),
        onDispatch,
      ),
    skip: (task: string, number: number, onDispatch?: () => void) =>
      question(task, number, 'skip', undefined, onDispatch),
    redirect: (
      task: string,
      input: typeof Redirect.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${taskPath(task)}/redirect`,
        Steering,
        defaults.health.replyBytes,
        Schema.encodeSync(Redirect)(input),
        onDispatch,
      ),
    comment: (
      task: string,
      input: typeof SteeringText.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${taskPath(task)}/comments`,
        Comment,
        defaults.health.replyBytes,
        Schema.encodeSync(SteeringText)(input),
        onDispatch,
      ),
    apply: (input: typeof Apply.Type, onDispatch?: () => void) =>
      write(
        '/definitions',
        Applied,
        defaults.controlBytes.definition,
        Schema.encodeSync(Apply)(input),
        onDispatch,
      ),
    createTask: Effect.fnUntraced(function* (
      {
        creationRef,
        keepPossibleSecrets,
        files,
        ...fields
      }: typeof CreateTask.Type & { files?: readonly InputFile[] },
      onDispatch?: () => void,
    ) {
      const upload = files?.length ? { files, failed: false } : undefined
      return yield* write(
        '/tasks',
        Creation,
        defaults.creationReplyBytes,
        {
          ...fields,
          creation_ref: creationRef,
          keep_possible_secrets: keepPossibleSecrets,
        },
        onDispatch,
        upload,
      ).pipe(
        Effect.mapError((error) =>
          upload?.failed && error._tag === 'OutcomeUnknownError'
            ? new IntegrityError({
                message: 'Input file changed size or could not be read.',
              })
            : error,
        ),
      )
    }),
    health: read('/health', Health, defaults.health.replyBytes),
    listTasks: (filters: typeof TaskFilters.Type = {}) => {
      const query = new URLSearchParams(filters)
      return read(
        query.size ? `/tasks?${query}` : '/tasks',
        TaskList,
        defaults.inspection.replyBytes,
      )
    },
    recovery: (id: string) =>
      read(
        `${taskPath(id)}/recovery`,
        ExecutionRecovery,
        defaults.inspection.replyBytes,
      ),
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
    gate,
    decideGate: (
      id: string,
      name: string,
      input: typeof Decision.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${gatePath(id, name)}/decision`,
        GateReply,
        defaults.health.replyBytes,
        Schema.encodeSync(Decision)(input),
        onDispatch,
      ),
    signalGate: (
      id: string,
      name: string,
      input: typeof Signal.Type,
      onDispatch?: () => void,
    ) =>
      write(
        `${gatePath(id, name)}/signal`,
        GateReply,
        defaults.health.replyBytes,
        Schema.encodeSync(Signal)(input),
        onDispatch,
      ),
    download,
    events,
    activity,
    conditionReads: (task: string, cursor: string) =>
      read(
        `${taskPath(task)}/events/${segment(cursor)}/reads`,
        ConditionReads,
        defaults.inspection.replyBytes,
      ),
    history,
    followEvidence,
    follow: (task: string, after?: string) =>
      followEvidence(task, after).pipe(
        Stream.map((event) => known(Schema.decodeSync(Evidence)(event))),
        Stream.flattenIterable,
      ),
    event,
    content,
  }
}
