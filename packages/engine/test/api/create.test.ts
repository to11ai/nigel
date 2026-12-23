import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdtempDisposable, readdir } from 'node:fs/promises'
import { createServer, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { fileActions } from '../../src/engine/background.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { BlobError, localBlobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { claimRun } from '../../src/runs/claim.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { applyProcess, chain } from '../helpers/engine.ts'
import { call, claim, claimed, report, runner } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const creationRef = 'a1234567-1234-4321-8123-123456789abc'
const token = 'local-control-token'
const options = (stored = new Map<string, string>()) =>
  Effect.gen(function* () {
    const content = ContentCheck.local(
      Effect.sync(() => ({ token, stored, declared: [], environment: {} })),
    )
    return {
      writes: {
        content,
        user: alice,
        clock: yield* TransactionClock,
        admission: yield* Admission,
      },
    }
  })
const client = (stored?: Map<string, string>) =>
  Effect.gen(function* () {
    const port = yield* listenForApi(
      token,
      yield* Database,
      yield* options(stored),
    )
    return apiClient(port, token)
  })

it.effect(
  'keeps both inputs visible with empty reads and replays only the original bytes',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          chain.replace(
            'agent: planner',
            'agent: planner\n      reads: []\n      files: [input/0, input/1]',
          ),
        )
        const blobs = memoryBlobs()
        const api = apiClient(
          yield* listenForApi(token, app, {
            ...(yield* options()),
            blobs,
            actions: yield* fileActions,
          }),
          token,
        )
        const inputs = [
          Buffer.from([0, 255, 13]),
          Buffer.alloc(2 ** 21 + 7, 128),
        ] as const
        const files = inputs.map((bytes, i) => ({
          path: `input/${i}`,
          size: bytes.length,
          bytes: [bytes],
        }))
        const input = { project, title: 'Plan', creationRef, files }
        const { id } = yield* api.createTask(input)
        assert.deepInclude(yield* api.createTask(input), { id, replayed: true })
        const events = yield* readThread(app, id)
        assert.deepEqual(
          events.map((e) => e.type),
          [
            'task.created',
            'artifact.added',
            'artifact.added',
            'stage.entered',
            'run.queued',
          ],
        )
        const { spec } = yield* claimed
        assert.deepEqual(
          spec.files.map((f) => f.path),
          ['input/0', 'input/1'],
        )
        for (const [i, file] of spec.files.entries()) {
          assert.deepInclude(events[i + 1], {
            actor: alice,
            trust: 'person',
            payload: { ...file, stage: '@input' },
          })
          assert.deepInclude(spec.catalogue[i], {
            stage: '@input',
            trust: 'person',
            available: true,
          })
          const stream = yield* blobs.read(id, file.digest)
          assert.isDefined(stream)
          const expected = inputs[i]
          assert.isDefined(expected)
          assert.isTrue(
            Buffer.concat(yield* Stream.runCollect(stream)).equals(expected),
          )
        }
        inputs[1].fill(42)
        const conflict = yield* Effect.flip(api.createTask(input))
        assert.equal(
          conflict._tag === 'ApiError' && conflict.error.code,
          'creation_conflict',
        )
        assert.isDefined(events[1])
        yield* removePayload(id, events[1].cursor, 'Private', alice)
        const removed = yield* Effect.flip(api.createTask(input))
        assert.equal(
          removed._tag === 'ApiError' && removed.error.code,
          'creation_input_removed',
        )
      }),
    ),
)

it.effect(
  'reads selects stage outputs separately from creation inputs and recovery can narrow both',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      artifacts: [{ file: summary }]
    check:
      needs: record
      run: check
      environment: docker-node
      artifacts: [{ file: private }]
    review:
      needs: check
      agent: planner
      prompt: Review the recording.
      reads: [record]
      files: [{ path: input/clip, optional: true }]
`)
        const blobs = memoryBlobs()
        const api = apiClient(
          yield* listenForApi(token, app, {
            ...(yield* options()),
            blobs,
            actions: yield* fileActions,
          }),
          token,
        )
        for (const { reads, visible, copied } of [
          {
            reads: undefined,
            visible: ['input/clip', 'summary'],
            copied: ['input/clip'],
          },
          { reads: [], visible: [], copied: [] },
          {
            reads: ['@input', 'check'],
            visible: ['input/clip'],
            copied: ['input/clip'],
          },
        ]) {
          const { id } = yield* api.createTask({
            project,
            title: 'Plan',
            files: [{ path: 'input/clip', size: 1, bytes: [Buffer.of(255)] }],
          })
          for (const path of ['summary', 'private']) {
            const bytes = Buffer.from(path)
            const digest = yield* blobs.put(id, Stream.succeed(bytes))
            yield* report(yield* claimed, {
              state: 'succeeded',
              result: { ok: true, exit_code: 0 },
              files: [{ path, digest, size: bytes.length }],
            })
          }
          const attempt = yield* claimRun(runner, { reads })
          assert.isDefined(attempt)
          assert.deepEqual(
            attempt.spec.files.map((file) => file.path),
            copied,
          )
          assert.deepEqual(
            attempt.spec.catalogue.map((file) => file.path),
            visible,
          )
          const reply = yield* call(attempt, 'get_task', {})
          if (!('task' in reply)) return assert.fail('expected the task')
          assert.deepEqual(
            reply.task.thread.files.map((file) => file.stage),
            attempt.spec.catalogue.map((file) => file.stage),
          )
        }
      }),
    ),
)

it.effect(
  'rejects incomplete sets and discards private uploads before replying',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const root = yield* Effect.acquireDisposable(
          Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'uploads-'))),
        )
        const blobs = localBlobs(root.path)
        const actions = yield* fileActions
        let full = false
        const routes = apiRoutes(4321, token, app, {
          ...(yield* options()),
          actions,
          blobs: {
            ...blobs,
            checkSpace: (size) =>
              full && size === token.length
                ? Effect.fail(
                    new BlobError({
                      code: 'ENOSPC',
                      message: 'full',
                      cause: null,
                    }),
                  )
                : blobs.checkSpace(size),
          },
        })
        const send = async (
          path: string,
          last: Uint8Array | ReadableStream,
          credential = token,
          signal?: AbortSignal,
        ) => {
          const metadata = Buffer.from(
            JSON.stringify({
              task: { project, title: 'Plan' },
              files: [
                { path: 'clip', size: 1 },
                { path, size: token.length },
              ],
            }),
          )
          const prefix = Buffer.alloc(4)
          prefix.writeUInt32BE(metadata.length)
          const first = Buffer.concat([prefix, metadata, Buffer.of(255)])
          const body =
            last instanceof Uint8Array
              ? Buffer.concat([first, last])
              : last.pipeThrough(
                  new TransformStream({
                    start(controller) {
                      controller.enqueue(first)
                    },
                  }),
                )
          const init = {
            method: 'POST',
            headers: {
              host: '127.0.0.1:4321',
              authorization: `Bearer ${credential}`,
              'content-type': 'application/vnd.nigel.task',
            },
            body,
            duplex: 'half',
            signal,
          }
          return routes.request('/tasks', init)
        }
        const clean = Effect.gen(function* () {
          assert.isUndefined(yield* claim())
          assert.deepEqual(yield* Effect.promise(() => readdir(root.path)), [])
        })
        const bytes = Buffer.alloc(token.length)
        assert.equal(
          (yield* Effect.promise(() => send('audio', bytes, 'wrong'))).status,
          401,
        )
        for (const path of [
          'clip',
          'clip/audio',
          '../audio',
          '/audio',
          'x'.repeat(501),
        ])
          assert.equal(
            (yield* Effect.promise(() => send(path, bytes))).status,
            422,
          )
        yield* clean
        const waiting = Promise.withResolvers<void>()
        let controller: ReadableStreamDefaultController | undefined
        const second = new ReadableStream(
          {
            start(c) {
              controller = c
            },
            pull() {
              waiting.resolve()
            },
          },
          { highWaterMark: 0 },
        )
        const pending = send('audio', second)
        yield* Effect.promise(() => waiting.promise)
        assert.isUndefined(yield* claim())
        yield* blobs.recover(actions)
        controller?.error(new Error('interrupted'))
        assert.equal((yield* Effect.promise(() => pending)).status, 422)
        yield* clean
        const abort = new AbortController()
        let cancelled = false
        const stalled = new ReadableStream(
          {
            pull() {
              abort.abort()
            },
            cancel() {
              cancelled = true
            },
          },
          { highWaterMark: 0 },
        )
        const aborted = yield* Effect.promise(() =>
          send('audio', stalled, token, abort.signal),
        )
        assert.isFalse(aborted.ok)
        assert.isTrue(cancelled)
        yield* clean
        for (const invalid of [
          Buffer.from(token),
          bytes.subarray(1),
          Buffer.alloc(token.length + 1),
        ]) {
          assert.equal(
            (yield* Effect.promise(() => send('audio', invalid))).status,
            422,
          )
          yield* clean
        }
        full = true
        assert.equal(
          (yield* Effect.promise(() => send('audio', bytes))).status,
          503,
        )
        yield* clean
        full = false
        const response = yield* Effect.promise(() => send('audio', bytes))
        assert.equal(response.status, 201)
        assert.equal((yield* Effect.promise(() => response.json())).number, 1)
      }),
    ),
)

it.effect('concurrent creations take one number and queue one run', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(chain)
      const api = yield* client()
      const input = { project, title: 'Plan', creationRef }
      const [a, b] = yield* Effect.all(
        [
          api.createTask(input),
          api.createTask({
            ...input,
            project: 'issue-to-pr',
            body: '',
            labels: [],
            needs: [],
          }),
        ],
        { concurrency: 'unbounded' },
      )
      assert.equal(a.id, b.id)
      assert.equal(a.number, 1)
      assert.equal(b.number, 1)
      assert.notEqual(a.replayed, b.replayed)
      const events = yield* readThread(app, a.id)
      assert.deepEqual(
        events.map((e) => e.type),
        ['task.created', 'stage.entered', 'run.queued'],
      )
      assert.deepInclude(events[0], { actor: alice, trust: 'person' })
      assert.deepInclude(yield* api.createTask({ project, title: 'Plan' }), {
        number: 2,
        replayed: false,
      })
    }),
  ),
)

it.effect(
  'checks credentials, fields and UUIDs and distinguishes 201 from 200',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const routes = apiRoutes(4321, token, app, yield* options())
        const post = (fields: object, credential = token) =>
          Effect.promise(async () =>
            routes.request('/tasks', {
              method: 'POST',
              headers: {
                host: '127.0.0.1:4321',
                authorization: `Bearer ${credential}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                project,
                title: 'Plan',
                creation_ref: creationRef,
                ...fields,
              }),
            }),
          )
        assert.equal((yield* post({}, 'wrong')).status, 401)
        for (const fields of [
          { actor: alice },
          { trust: 'person' },
          { creation_ref: creationRef.toUpperCase() },
          { creation_ref: creationRef.replace('4321', '7321') },
          { creation_ref: creationRef.replace('8123', '0123') },
          { creation_ref: null },
        ]) {
          const response = yield* post(fields)
          assert.equal(response.status, 422)
          assert.include((yield* Effect.promise(() => response.json())).error, {
            code: 'invalid_input',
            field: Object.keys(fields)[0],
          })
        }
        assert.equal((yield* post({})).status, 201)
        assert.equal((yield* post({})).status, 200)
      }),
    ),
)

it.effect(
  'replays resolved needs after cancellation and a new definition, preserving omitted start and label order',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const api = yield* client()
        const a = yield* api.createTask({ project, title: 'A' })
        const b = yield* api.createTask({ project, title: 'B' })
        const input = {
          project,
          title: 'Plan',
          labels: ['a', 'b', 'a'],
          creationRef,
          needs: [a.id, b.id],
        }
        const original = yield* api.createTask(input)
        const explicit = {
          ...input,
          creationRef: 'b1234567-1234-4321-8123-123456789abc',
          start: 'plan',
        }
        const second = yield* api.createTask(explicit)
        yield* cancelTask({ task: a.id, writer: 'person', actor: alice })
        yield* applyFiles(yield* fixtureFiles, { project })
        assert.deepEqual(yield* api.createTask(explicit), {
          ...second,
          replayed: true,
        })
        const before = yield* readThread(app, original.id)
        assert.deepEqual(
          yield* api.createTask({
            ...input,
            needs: ['issue-to-pr#2', a.id, b.id],
          }),
          { ...original, replayed: true },
        )
        for (const change of [
          { start: 'plan' },
          { labels: ['a', 'a', 'b'] },
          { labels: ['a', 'b'] },
          { needs: [a.id] },
          { body: ' ' },
          { title: 'plan' },
        ]) {
          const error = yield* Effect.flip(
            api.createTask({ ...input, ...change }),
          )
          assert.include(error, { status: 409 })
          assert.equal(
            error._tag === 'ApiError' && error.error.code,
            'creation_conflict',
          )
        }
        assert.deepEqual(yield* readThread(app, original.id), before)
        const other = yield* applyFiles(named(yield* fixtureFiles, 'other'))
        assert.deepInclude(
          yield* api.createTask({
            project: other.project,
            title: 'Plan',
            creationRef,
          }),
          { number: 1, replayed: false },
        )
      }),
    ),
)

it.effect(
  'compares only masked content and stops comparing after removal',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const stored = new Map([['VALUE', 'private-value']])
        const api = yield* client(stored)
        const input = {
          project,
          title: token,
          body: 'private-value',
          creationRef,
        }
        const task = yield* api.createTask(input)
        assert.deepEqual(task.masking, { replacements: 2 })
        const [event] = yield* readThread(app, task.id)
        assert.include(event?.payload, { title: '***', body: '***' })
        assert.deepEqual(
          yield* api.createTask({ ...input, title: '***', body: '***' }),
          { id: task.id, number: 1, replayed: true },
        )
        stored.set('VALUE', 'changed-value')
        const conflict = yield* Effect.flip(api.createTask(input))
        assert.equal(
          conflict._tag === 'ApiError' && conflict.error.code,
          'creation_conflict',
        )
        yield* removePayload(task.id, event?.cursor ?? '', 'Private', alice)
        for (const body of ['changed-value', 'different']) {
          const error = yield* Effect.flip(api.createTask({ ...input, body }))
          assert.include(error, { status: 409 })
          assert.equal(
            error._tag === 'ApiError' && error.error.code,
            'creation_input_removed',
          )
        }
      }),
    ),
)

it.effect('recovers explicitly when the database loses the commit reply', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(chain)
      let attempts = 0
      const port = yield* listenForApi(
        token,
        {
          ...app,
          transaction: (body) =>
            app
              .transaction(body)
              .pipe(
                Effect.tap(() =>
                  ++attempts === 1
                    ? Effect.fail(
                        new NoAnswerError({ message: 'lost', cause: null }),
                      )
                    : Effect.void,
                ),
              ),
        },
        yield* options(),
      )
      const api = apiClient(port, token)
      const input = { project, title: 'Plan', creationRef }
      assert.equal(
        (yield* Effect.flip(api.createTask(input)))._tag,
        'OutcomeUnknownError',
      )
      assert.equal(attempts, 1)
      assert.deepInclude(yield* api.createTask(input), {
        number: 1,
        replayed: true,
      })
    }),
  ),
)

it('distinguishes a failed local source from a lost creation reply', async () => {
  let completed = 0
  const server = createServer((req, res) => {
    req.on('end', () => {
      completed++
      res.destroy()
    })
    req.resume()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    async function* broken() {
      yield Buffer.of(1)
      throw new Error('private source detail')
    }
    for (const [bytes, expected] of [
      [[Buffer.of(1)], 'IntegrityError'],
      [[Buffer.of(1, 2), Buffer.of(3)], 'IntegrityError'],
      [broken(), 'IntegrityError'],
      [[Buffer.of(1, 2)], 'OutcomeUnknownError'],
    ] as const) {
      const error = await Effect.runPromise(
        Effect.flip(
          apiClient(address.port, token).createTask({
            project: 'example',
            title: 'Plan',
            creationRef,
            files: [{ path: 'clip', size: 2, bytes }],
          }),
        ),
      )
      assert.equal(error._tag, expected)
      assert.notInclude(error.message, 'private source detail')
    }
    assert.equal(completed, 1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

it('keeps an early upload refusal even when the source fails before the reply ends', async () => {
  const server = createServer()
  const closed = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<void>()
  const replies = channel('http.client.response.finish')
  const observe = (message: unknown) => {
    const address = server.address()
    if (
      address &&
      typeof address !== 'string' &&
      message &&
      typeof message === 'object' &&
      'response' in message &&
      message.response instanceof IncomingMessage &&
      message.response.socket.remotePort === address.port &&
      message.response.statusCode === 422
    )
      refused.resolve()
  }
  server.on('checkContinue', (req, res) => {
    res.writeContinue()
    req.once('data', () => {
      res.writeHead(422, { 'content-type': 'application/json' })
      res.write('{"error":')
      void closed.promise.then(() =>
        res.end('{"code":"invalid_input","message":"Invalid path."}}'),
      )
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  replies.subscribe(observe)
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    async function* source() {
      try {
        yield Buffer.of(3)
        await refused.promise
        throw new Error('source closed')
      } finally {
        closed.resolve()
      }
    }
    const error = await Effect.runPromise(
      Effect.flip(
        apiClient(address.port, token).createTask({
          project: 'example',
          title: 'Plan',
          creationRef,
          files: [{ path: '../clip', size: 101, bytes: source() }],
        }),
      ),
    )
    assert.deepInclude(error, { _tag: 'ApiError', status: 422 })
  } finally {
    replies.unsubscribe(observe)
    server.closeAllConnections()
    server.close()
  }
})

it('does not resend a write after losing its reply', async () => {
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    req.resume()
    res.destroy()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    for (const files of [
      [],
      [{ path: 'clip', size: 1, bytes: [Buffer.of(3)] }],
    ]) {
      const error = await Effect.runPromise(
        Effect.flip(
          apiClient(address.port, token).createTask({
            project: 'example',
            title: 'Plan',
            creationRef,
            files,
          }),
        ),
      )
      assert.equal(error._tag, 'OutcomeUnknownError')
      assert.equal(requests, files.length ? 2 : 1)
    }
  } finally {
    server.close()
  }
})
