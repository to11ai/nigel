import { Effect, Latch, Result, Schema } from 'effect'
import type { Handler } from 'hono'
import { observeTask } from '../engine/inspection.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { NotFoundError } from '../store/not-found.ts'
import { findTask } from '../store/task.ts'
import { readLivePage } from '../store/thread.ts'
import { Failure, Observation } from './contract.ts'

const limits = defaults.live

function invalid(field: string) {
  return Response.json(
    Failure.make({
      error: { code: 'invalid_input', message: 'Invalid query.', field },
    }),
    { status: 422 },
  )
}

function full() {
  return Response.json(
    Failure.make({
      error: { code: 'capacity_exceeded', message: 'Too many readers.' },
    }),
    { status: 503, headers: { 'Retry-After': '1' } },
  )
}

export function liveReads(database: Database['Service']) {
  const readers = new Map<string, Set<Latch.Latch>>()
  let connected = false
  const wake = (task: string) => {
    for (const reader of readers.get(task) ?? []) reader.openUnsafe()
  }
  const change = (up: boolean) => {
    connected = up
    for (const task of readers.keys()) wake(task)
  }
  const listen = database.listen
    ? Effect.forever(
        database
          .listen(wake, () => change(true))
          .pipe(
            Effect.andThen(() => {
              change(false)
              return Effect.sleep(limits.disconnectedMs)
            }),
          ),
      )
    : Effect.void

  // Keep a wake-up that arrives during a snapshot or a blocked write.
  function subscribe(task: string) {
    const set = readers.get(task) ?? new Set<Latch.Latch>()
    const latch = Latch.makeUnsafe()
    set.add(latch)
    readers.set(task, set)
    return {
      pause: (left: number) =>
        latch.await.pipe(
          Effect.timeoutOption(
            Math.ceil(
              Math.min(left, connected ? limits.pollMs : limits.disconnectedMs),
            ),
          ),
          Effect.andThen(latch.close),
        ),
      close: () => {
        set.delete(latch)
        if (!set.size) readers.delete(task)
      },
    }
  }

  let waiting = 0
  const wait: Handler = async (c) => {
    const query = new URL(c.req.url).searchParams
    for (const key of query.keys())
      if (key !== 'timeout' || query.getAll(key).length > 1) return invalid(key)
    const raw = query.get('timeout') ?? '0'
    const timeout = Number(raw)
    if (!/^\d+$/.test(raw) || timeout > limits.waitMs) return invalid('timeout')
    if (timeout && waiting >= limits.waits) return full()
    if (timeout) waiting++
    const deadline = performance.now() + timeout
    const check = Effect.scoped(
      Effect.gen(function* () {
        const task = yield* database.transaction((tx) =>
          findTask(tx, c.req.param('id') ?? ''),
        )
        const reader = yield* Effect.acquireRelease(
          Effect.sync(() => subscribe(task)),
          (reader) => Effect.sync(reader.close),
        )
        const observe = observeTask({ task })
        let value = yield* observe
        while (value.state === 'open' || value.state === 'blocked') {
          const left = deadline - performance.now()
          if (left <= 0) break
          yield* reader.pause(left)
          const remaining = Math.ceil(deadline - performance.now())
          if (remaining <= 0) break
          value = yield* observe.pipe(
            Effect.timeoutOrElse({
              duration: remaining,
              orElse: () => Effect.succeed(value),
            }),
          )
        }
        return c.json(yield* Schema.encodeEffect(Observation)(value))
      }),
    )
    try {
      return await Effect.runPromise(
        check.pipe(
          Effect.provideService(Database, database),
          Effect.catchTag('NotFoundError', () =>
            Effect.succeed(
              c.json(
                Failure.make({
                  error: { code: 'not_found', message: 'Task not found.' },
                }),
                404,
              ),
            ),
          ),
        ),
        { signal: c.req.raw.signal },
      )
    } finally {
      if (timeout) waiting--
    }
  }
  let streams = 0
  const stream: Handler = async (c) => {
    if (c.req.method === 'HEAD') return c.body(null, 405, { Allow: 'GET' })
    const query = new URL(c.req.url).searchParams
    for (const key of query.keys())
      if (key !== 'after' || query.getAll(key).length > 1) return invalid(key)
    c.req.raw.signal.throwIfAborted()
    if (streams >= limits.streams) return full()
    streams++
    let after =
      c.req.header('Last-Event-ID') || (query.get('after') ?? undefined)
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, c.req.raw.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const close = () => stop.abort()
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        streams--
      },
      { once: true },
    )
    try {
      const task = await Effect.runPromise(
        database.transaction((tx) => findTask(tx, c.req.param('id') ?? '')),
        { signal },
      )
      signal.throwIfAborted()
      const reader = subscribe(task)
      signal.addEventListener('abort', reader.close, { once: true })
      const first = await Effect.runPromise(
        Effect.result(readLivePage(database, task, after)),
        { signal },
      )
      if (Result.isFailure(first)) {
        close()
        if (first.failure._tag === 'CursorError')
          return c.json(
            Failure.make({
              error: {
                code: 'invalid_cursor',
                message: 'Invalid cursor.',
                field: 'after',
              },
            }),
            400,
          )
        throw first.failure
      }
      let page = first.success
      let index = 0
      let last = performance.now()
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            clearTimeout(timer)
            const send = (frame: string) => {
              controller.enqueue(Buffer.from(frame))
              last = performance.now()
              timer = setTimeout(() => {
                close()
                controller.close()
                c.env?.outgoing?.destroy()
              }, limits.writeMs)
            }
            try {
              while (!signal.aborted) {
                const event = page.events[index++]
                if (event) {
                  after = event.cursor
                  return send(
                    `id: ${after}\ndata: ${JSON.stringify(event)}\n\n`,
                  )
                }
                // Release payloads before waiting or fetching the next bounded page.
                page.events.length = 0
                if (!page.has_more) {
                  if (page.through) {
                    controller.enqueue(Buffer.from('event: end\ndata: {}\n\n'))
                    controller.close()
                    close()
                    return
                  }
                  const left = last + limits.heartbeatMs - performance.now()
                  if (left <= 0) return send(': idle\n\n')
                  await Effect.runPromise(reader.pause(left), { signal })
                }
                page = await Effect.runPromise(
                  readLivePage(database, task, after, page.through),
                  { signal },
                )
                index = 0
              }
            } catch (error) {
              close()
              controller.error(error)
            }
          },
          cancel: close,
        },
        { highWaterMark: 0 },
      )
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
        },
      })
    } catch (error) {
      close()
      if (error instanceof NotFoundError)
        return c.json(
          Failure.make({
            error: { code: 'not_found', message: 'Task not found.' },
          }),
          404,
        )
      throw error
    }
  }
  return { wait, stream, listen }
}
