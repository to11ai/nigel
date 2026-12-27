import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readLivePage } from '../../src/store/thread.ts'
import { observeTimers } from '../helpers/clock.ts'
import { createProjectAndTask, newTask } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

const headers = { Authorization: 'Bearer local' }

// The peer receives the close after the local interrupt has returned.
const afterRelease = (url: string) =>
  Effect.promise((signal) =>
    /* external poll: the HTTP peer has no quota release notification */ vi.waitUntil(
      async () => {
        const reply = await fetch(url, { headers, signal })
        if (reply.status !== 503) return reply
        await reply.body?.cancel()
      },
      { timeout: 2000 },
    ),
  )

const setLimits = (
  limits: Partial<Record<keyof typeof defaults.live, number>>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = { ...defaults.live }
      Object.assign(defaults.live, limits)
      return saved
    }),
    (saved) =>
      Effect.sync(() => {
        Object.assign(defaults.live, saved)
      }),
  )

// Why above the suite ceiling: only a wake-up can end a case with these limits.
const withoutPolling = setLimits({
  waitMs: 120_000,
  pollMs: 120_000,
  heartbeatMs: 120_000,
})

it.effect(
  'keeps a terminal cutoff across pages and includes later writes on a fresh read',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* cancelTask({ task, writer: 'person', actor: alice })
        const page = yield* readLivePage(app, task)
        assert.isDefined(page.through)
        const later = yield* comment(task, 'after close')
        const last = yield* readLivePage(
          app,
          task,
          page.events[0]?.cursor,
          page.through,
        )
        assert.deepEqual(last.events, page.events.slice(1))
        const client = apiClient(yield* listenForApi('local', app), 'local')
        const events = yield* Stream.runCollect(
          client.follow(task, page.through),
        )
        assert.deepEqual(
          events.map((e) => e.cursor),
          [later.cursor],
        )
      }),
    ),
)

it.effect(
  'heartbeats while idle, polls after lost notifications and frees both quotas on interrupt',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* setLimits({ streams: 1, waits: 1, heartbeatMs: 60, pollMs: 100 })
        const { task } = yield* createProjectAndTask
        const ready = Promise.withResolvers<void>()
        const port = yield* listenForApi('local', {
          ...app,
          listen: (_, up) =>
            Effect.sync(() => {
              up()
              ready.resolve()
            }).pipe(Effect.andThen(Effect.never)),
        })
        yield* Effect.promise(() => ready.promise)
        const client = apiClient(port, 'local')
        const { streamCursor } = yield* client.task(task)
        const base = `http://127.0.0.1:${port}/tasks/${task}`
        const url = `${base}/events/stream?after=${streamCursor}`
        const waiting = yield* Effect.forkChild(client.wait(task))
        const reply = yield* Effect.promise(() => fetch(url, { headers }))
        const reader = reply.body?.getReader()
        assert.isDefined(reader)
        const read = Effect.promise(() => reader.read()).pipe(
          Effect.map((r) => new TextDecoder().decode(r.value)),
        )
        assert.equal(yield* read, ': idle\n\n')
        for (const path of [url, `${base}/wait?timeout=1`]) {
          const busy = yield* Effect.promise(() => fetch(path, { headers }))
          assert.equal(busy.status, 503)
          assert.equal(busy.headers.get('retry-after'), '1')
        }
        assert.equal((yield* client.wait(task, 0)).state, 'open')
        const added = yield* comment(task, 'missed')
        let frame = yield* read
        while (!frame.includes('id: ')) frame = yield* read
        assert.include(frame, `id: ${added.cursor}\n`)
        yield* Fiber.interrupt(waiting)
        yield* Effect.promise(() => reader.cancel())
        const recovered = yield* afterRelease(`${base}/wait?timeout=1`)
        assert.equal(
          (yield* Effect.promise(() => recovered.json())).state,
          'open',
        )
        const resumed = yield* afterRelease(url)
        assert.equal(resumed.status, 200)
        yield* Effect.promise(() => resumed.body?.cancel() ?? Promise.resolve())
        yield* cancelTask({ task, writer: 'person', actor: alice })
        assert.equal((yield* client.wait(task, 1000)).state, 'cancelled')
      }),
    ),
)

it.effect(
  'cuts off a blocked socket without holding a transaction or sending end',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        yield* setLimits({ streams: 1, writeMs: 150 })
        const { task, project } = yield* createProjectAndTask
        const independent = yield* createTask(newTask(project))
        const { cursor: after } = yield* comment(task, 'start')
        for (let i = 0; i < 6; i++) yield* comment(task, 'large')
        yield* owner.query(
          `update events set payload=jsonb_build_object('text',repeat('x',2000000)) where task=$1 and type='comment.added' and cursor<>$2`,
          [task, after],
        )
        const port = yield* listenForApi('local', app)
        const url = `http://127.0.0.1:${port}/tasks/${task}/events/stream?after=`
        const request = get(url + after, { headers })
        const response = yield* Effect.promise(() =>
          once(request, 'response').then(([r]) => r),
        )
        response.pause()
        const busy = yield* Effect.promise(() =>
          fetch(url + after, { headers }),
        )
        assert.equal(busy.status, 503)
        yield* comment(independent.id, 'another task')
        yield* cancelTask({ task, writer: 'person', actor: alice })
        const cursor = (yield* apiClient(port, 'local').task(task)).streamCursor
        const next = yield* afterRelease(url + cursor)
        assert.isEmpty(
          yield* app.query(
            `select pid from pg_stat_activity where datname=current_database() and state='idle in transaction'`,
          ),
        )
        assert.equal(next.status, 200)
        assert.equal(
          yield* Effect.promise(() => next.text()),
          'event: end\ndata: {}\n\n',
        )
        const bytes = yield* Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              let body = ''
              response.on('data', (chunk: Buffer) => {
                body += chunk.toString()
              })
              response.on('close', () => resolve(body))
              response.resume()
            }),
        )
        assert.include(bytes, 'id: ')
        assert.notInclude(bytes, 'event: end')
      }),
    ),
)

it.effect(
  'backs off on gateway failures and resumes only complete frames',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const first = yield* comment(task, 'one')
        const second = yield* comment(task, 'two')
        const frame = (event: typeof first) =>
          `id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`
        const paths: string[] = []
        const gateways = [502, 503, 504].map((status) => ({
          status,
          closed: Promise.withResolvers<void>(),
        }))
        const requests = Array.from({ length: 4 }, () =>
          Promise.withResolvers<void>(),
        )
        const server = createServer((req, res) => {
          requests[paths.length]?.resolve()
          const gateway = gateways[paths.length]
          paths.push(req.url ?? '')
          if (gateway) {
            // Leave the body unfinished. Only the client can close this socket.
            res.once('close', () => gateway.closed.resolve())
            res.writeHead(gateway.status)
            res.write('incomplete')
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          if (paths.length === 4)
            return res.end(
              `: idle\n\n${frame(first)}${frame(second).slice(0, -1)}`,
            )
          if (paths.length === 5)
            return res.end(`${frame(second)}event: end\ndata: {}\n\n`)
          res.end('id: bad\ndata: {}\n\n')
        })
        yield* Effect.acquireRelease(
          Effect.promise(() =>
            once(server.listen(0, '127.0.0.1'), 'listening'),
          ),
          () =>
            Effect.sync(() => {
              server.close()
              server.closeAllConnections()
            }),
        )
        const address = server.address()
        if (!address || typeof address === 'string')
          return yield* Effect.die('Expected TCP')
        const client = apiClient(address.port, 'local')
        const { provide, starts } = yield* observeTimers(
          (ms) => ms > 0 && ms < 5000,
        )
        const reading = yield* Effect.forkChild(
          Stream.runCollect(client.follow(task)).pipe(provide),
        )
        for (const [index, ms] of [1000, 2000, 4000, 1000].entries()) {
          const request = requests[index]
          assert.isDefined(request)
          yield* Effect.promise(() => request.promise)
          const gateway = gateways[index]
          if (gateway) yield* Effect.promise(() => gateway.closed.promise)
          assert.equal(yield* Queue.take(starts), ms)
          yield* /* virtual timer: before reconnect */ TestClock.adjust(ms - 1)
          assert.lengthOf(paths, index + 1)
          yield* /* virtual timer: reconnect */ TestClock.adjust(1)
        }
        const events = yield* Fiber.join(reading)
        assert.deepEqual(
          events.map((e) => e.cursor),
          [first.cursor, second.cursor],
        )
        assert.equal(
          paths[4],
          `/tasks/${task}/events/stream?after=${first.cursor}`,
        )
        assert.equal(
          (yield* Effect.flip(Stream.runDrain(client.follow(task))))._tag,
          'ProtocolError',
        )
      }),
    ),
)

it.effect(
  'shares one listener, coalesces a transaction and reconnects after a lost session',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* withoutPolling
        const messages: string[] = []
        const notified = Promise.withResolvers<void>()
        const { provide, starts } = yield* observeTimers((ms) => ms === 300)
        const ready = Promise.withResolvers<void>()
        const ended = Promise.withResolvers<void>()
        const back = Promise.withResolvers<void>()
        let connections = 0
        const listen = app.listen
        assert.isDefined(listen)
        const port = yield* listenForApi('local', {
          ...app,
          listen: (wake, connected) =>
            listen(
              (task) => {
                messages.push(task)
                notified.resolve()
                wake(task)
              },
              () => {
                connected()
                if (++connections === 1) ready.resolve()
                else back.resolve()
              },
            ).pipe(Effect.ensuring(Effect.sync(() => ended.resolve()))),
        }).pipe(provide)
        yield* Effect.promise(() => ready.promise)
        const { task } = yield* createProjectAndTask
        const url = `http://127.0.0.1:${port}/tasks/${task}/events/stream`
        const a = yield* Effect.promise(() => fetch(url, { headers }))
        const b = yield* Effect.promise(() => fetch(url, { headers }))
        yield* Effect.promise(() => notified.promise)
        assert.deepEqual(messages, [task])
        const sessions = yield* app.query(
          `select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and query='listen nigel_task'`,
        )
        assert.lengthOf(sessions, 1)
        yield* Effect.promise(() => ended.promise)
        yield* Queue.take(starts)
        yield* cancelTask({ task, writer: 'person', actor: alice })
        yield* TestClock.adjust(299)
        assert.equal(connections, 1)
        yield* TestClock.adjust(1)
        yield* Effect.promise(() => back.promise)
        for (const r of [a, b])
          assert.match(
            yield* Effect.promise(() => r.text()),
            /task.cancelled.*\n\nevent: end/s,
          )
        assert.deepEqual(messages, [task])
      }),
    ),
)

it.effect(
  'expires with the last snapshot even when the next check stalls',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* setLimits({ disconnectedMs: 20 })
        const { task } = yield* createProjectAndTask
        let checks = 0
        const port = yield* listenForApi('local', {
          ...app,
          listen: undefined,
          transaction: (body) =>
            app.transaction((tx) =>
              body({
                query: (sql, params) =>
                  sql.includes('from questions') && ++checks > 1
                    ? Effect.never
                    : tx.query(sql, params),
              }),
            ),
        })
        const reply = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/tasks/${task}/wait?timeout=300`, {
            headers,
            signal:
              /* external deadline: a stalled HTTP read must end */ AbortSignal.timeout(
                2000,
              ),
          }),
        )
        assert.equal(checks, 2)
        assert.equal((yield* Effect.promise(() => reply.json())).state, 'open')
      }),
    ),
)

it.effect('expires with the last head and stops for a question', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const port = yield* listenForApi('local', app)
      const client = apiClient(port, 'local')
      const url = `http://127.0.0.1:${port}/tasks/${task}/wait`
      for (const timeout of ['-1', '30001', '1.5', '', '1&timeout=2']) {
        const reply = yield* Effect.promise(() =>
          fetch(`${url}?timeout=${timeout}`, { headers }),
        )
        assert.equal(reply.status, 422)
        assert.include((yield* Effect.promise(() => reply.json())).error, {
          field: 'timeout',
        })
      }
      const initial = {
        state: 'open' as const,
        reason: null,
        head: (yield* client.task(task)).head,
      }
      assert.deepEqual(yield* client.wait(task, 40), initial)
      yield* comment(task, 'new head')
      const latest = { ...initial, head: (yield* client.task(task)).head }
      // Why a scripted peer: an early open snapshot must leave the client
      // waiting for the rest of its deadline, even if only one millisecond remains.
      const paths: string[] = []
      const peer = createServer((req, res) => {
        paths.push(req.url ?? '')
        vi.advanceTimersByTime(paths.length === 1 ? 39 : 1)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(paths.length === 1 ? initial : latest))
      })
      yield* Effect.promise(() =>
        once(peer.listen(0, '127.0.0.1'), 'listening'),
      )
      try {
        const address = peer.address()
        if (!address || typeof address === 'string')
          return yield* Effect.die('Expected TCP')
        vi.useFakeTimers({ toFake: ['performance'] })
        assert.deepEqual(
          yield* apiClient(address.port, 'local').wait(task, 40),
          latest,
        )
        assert.deepEqual(paths, [
          `/tasks/${task}/wait?timeout=40`,
          `/tasks/${task}/wait?timeout=1`,
        ])
      } finally {
        vi.useRealTimers()
        peer.close()
        peer.closeAllConnections()
      }
      const run = yield* claimed
      yield* call(run, 'ask', { questions: [{ text: 'Proceed?' }] })
      const waiting = yield* client.wait('issue-to-pr#1')
      assert.equal(waiting.state, 'waiting')
      assert.deepEqual(waiting.waitsFor, { gates: [], questions: [1] })
      assert.deepEqual(waiting.head, (yield* client.task(task)).head)
    }),
  ),
)

it.effect(
  'joins after the snapshot and drains through confirmation after cancellation',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* withoutPolling
        const { task } = yield* createProjectAndTask
        const run = yield* claimed
        const ready = Promise.withResolvers<void>()
        const observed = Promise.withResolvers<void>()
        const listen = app.listen
        assert.isDefined(listen)
        const port = yield* listenForApi('local', {
          ...app,
          listen: (wake, connected) =>
            listen(wake, () => {
              connected()
              ready.resolve()
            }),
          transaction: (body) => {
            let observes = false
            return app
              .transaction((tx) =>
                body({
                  query: (sql, params) => {
                    observes ||= sql.includes('from questions')
                    return tx.query(sql, params)
                  },
                }),
              )
              .pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (observes) observed.resolve()
                  }),
                ),
              )
          },
        })
        yield* Effect.promise(() => ready.promise)
        const client = apiClient(port, 'local')
        const waiting = yield* Effect.forkChild(client.wait(task))
        // The wait has read the open task, so only a later wake-up can end it.
        yield* Effect.promise(() => observed.promise)
        const { streamCursor: after } = yield* client.task(task)
        const url = `http://127.0.0.1:${port}/tasks/${task}/events/stream?after=bad`
        const bad = yield* Effect.promise(() => fetch(url, { headers }))
        assert.equal(bad.status, 400)
        assert.equal(
          (yield* Effect.promise(() => bad.json())).error.code,
          'invalid_cursor',
        )
        yield* comment(task, 'between requests')
        yield* cancelTask({ task, writer: 'person', actor: alice })
        assert.equal((yield* Fiber.join(waiting)).state, 'cancelled')
        assert.equal((yield* client.wait(task)).state, 'cancelled')
        const reply = yield* Effect.promise(() =>
          fetch(url, { headers: { ...headers, 'Last-Event-ID': after } }),
        )
        assert.equal(reply.status, 200)
        yield* confirmOver({
          run: run.run,
          attempt: run.attempt,
          activeMs: 500,
        })
        const frames = (yield* Effect.promise(() => reply.text())).split('\n\n')
        assert.deepEqual(frames.splice(-2), ['event: end\ndata: {}', ''])
        const events = frames.map((frame) => {
          const [id, data] = frame.split('\n')
          assert.isDefined(data)
          const event = JSON.parse(data.slice(6))
          assert.equal(id, `id: ${event.cursor}`)
          return event.type
        })
        assert.equal(events[0], 'comment.added')
        assert.equal(events.at(-1), 'run.over')
      }),
    ),
)
