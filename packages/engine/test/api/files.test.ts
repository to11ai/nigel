import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { runCli } from '../../src/cli/run.ts'
import { createTask } from '../../src/engine/create.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { applyProcess, newTask } from '../helpers/engine.ts'
import { claimed, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'

it.effect(
  'inspects, downloads and decides the opening even after a path changes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: edit
  stages:
    edit:
      loop:
        stages:
          record:
            run: record
            environment: docker-node
            artifacts: [{ file: out/audio.bin }, { file: clip }, { file: draft }]
          review:
            needs: record
            approval:
              who: owner
              files: [clip, 'out/**', 'out/*.bin']
`)
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-review-'))),
          (dir) =>
            Effect.promise(() => rm(dir, { recursive: true, force: true })),
        )
        const blobs = localBlobs(root)
        const db = yield* Database
        const port = yield* listenForApi(token, db, {
          blobs,
          writes: {
            user: alice,
            clock: yield* TransactionClock,
            admission: yield* Admission,
            content: ContentCheck.local(
              Effect.sync(() => ({
                token,
                stored: new Map(),
                declared: [],
                environment: {},
              })),
            ),
          },
        })
        const client = apiClient(port, token)
        const cli = (...args: string[]) =>
          Effect.promise(async () => {
            const stdout: string[] = []
            const stderr: string[] = []
            const code = await runCli(['task', ...args, '--json'], {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: token,
              },
              stdout: (line) => stdout.push(line),
              stderr: (line) => stderr.push(line),
            })
            assert.equal(code, 0, stderr.join('\n') + stdout.join('\n'))
            return JSON.parse(stdout.join('\n'))
          })
        yield* cli('create', '--project', project, '--title', 'Review cut')
        const { id } = yield* client.task('issue-to-pr#1')
        const bytes = Buffer.from([0, 255, 128, 13, 10])
        const digest = yield* blobs.put(id, Stream.succeed(bytes))
        const empty = yield* blobs.put(id, Stream.empty)
        const produce = () =>
          Effect.gen(function* () {
            yield* report(yield* claimed, {
              state: 'succeeded',
              result: { ok: true, exit_code: 0 },
              files: ['out/audio.bin', 'clip', 'draft'].map((path) => ({
                path,
                size: bytes.length,
                digest,
              })),
            })
          })
        yield* produce()
        const snapshot = yield* client.task(id)
        const [audio, clip] = snapshot.files
        assert.isDefined(audio)
        assert.isDefined(clip)
        assert.deepStrictEqual(
          snapshot.files.map((f) => f.path),
          ['out/audio.bin', 'clip', 'draft'],
        )
        const first = yield* cli('approval', 'show', id, 'review')
        assert.equal(first.subjectReference, null)
        assert.deepStrictEqual(first.subject, { files: [audio, clip] })
        assert.equal(first.fileCount, 2)
        yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: {
              stage: 'record',
              path: 'clip',
              size: 0,
              digest: empty,
              replaces: clip.cursor,
            },
          }),
        )
        assert.equal(
          (yield* client.task(id)).files.find((f) => f.path === 'clip')?.size,
          0,
        )
        const output = join(root, 'evidence')
        yield* cli(
          'download',
          id,
          '--approval',
          'review',
          '--digest',
          first.digest,
          '-o',
          output,
        )
        for (const path of ['out/audio.bin', 'clip']) {
          assert.deepStrictEqual(
            yield* Effect.promise(() => readFile(join(output, path))),
            bytes,
          )
        }
        yield* cli('reject', id, 'review', '--digest', first.digest)
        yield* produce()
        const second = yield* cli('approval', 'show', id, 'review')
        assert.notEqual(second.digest, first.digest)
        assert.equal(second.subject.files[0].digest, audio.digest)
        assert.notEqual(second.subject.files[0].cursor, audio.cursor)
        const stale = yield* Effect.flip(
          client.decideGate(id, 'review', {
            decision: 'approved',
            digest: first.digest,
          }),
        )
        if (stale._tag !== 'ApiError') return assert.fail('expected refusal')
        assert.equal(stale.error.code, 'digest_mismatch')
        yield* cli('approve', id, 'review', '--digest', second.digest)
        const thread = yield* readThread(db, id)
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'gate.opened')
            .map((e) => (e.payload as PayloadOf<'gate.opened'>).files),
          [
            [audio.cursor, clip.cursor],
            second.subject.files.map((f: { cursor: string }) => f.cursor),
          ],
        )
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'gate.answered')
            .map((e) => {
              const { digest, shown } = e.payload as PayloadOf<'gate.answered'>
              return [digest, shown]
            }),
          [
            [first.digest, 'none'],
            [second.digest, 'none'],
          ],
        )
        const removed = yield* removePayload(
          id,
          audio.cursor,
          'Remove first recording',
          alice,
        )
        assert.isTrue(removed.removed)
        assert.deepInclude(removed.emptied, {
          what: 'gate_subject',
          gate: 'review',
          entry: 1,
        })
        assert.notDeepInclude(removed.emptied, {
          what: 'gate_subject',
          gate: 'review',
          entry: 2,
        })
      }),
    ),
)

const recording = Effect.gen(function* () {
  const { project } = yield* applyProcess(`process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      artifacts: [{ file: clip }, { file: copy }]
    replace:
      needs: record
      run: replace
      environment: docker-node
      artifacts: [{ file: clip }]
`)
  const { id } = yield* createTask(newTask(project))
  const blobs = memoryBlobs()
  const bytes = Uint8Array.of(0, 255, 128, 13, 10)
  const digest = yield* blobs.put(id, Stream.succeed(bytes))
  const empty = yield* blobs.put(id, Stream.empty)
  for (const files of [
    ['clip', 'copy'].map((path) => ({ path, size: bytes.length, digest })),
    [{ path: 'clip', size: 0, digest: empty }],
  ]) {
    yield* report(yield* claimed, {
      state: 'succeeded',
      result: { ok: true, exit_code: 0 },
      files,
    })
  }
  const database = yield* Database
  const events = yield* readThread(database, id)
  const [first, copy, replacement] = events.filter(
    (event) => event.type === 'artifact.added',
  )
  assert.isDefined(first)
  assert.isDefined(copy)
  assert.isDefined(replacement)
  return {
    id,
    project,
    database,
    blobs,
    bytes,
    digest,
    first: first.cursor,
    copy: copy.cursor,
    replacement: replacement.cursor,
  }
})

it.effect(
  'downloads the exact version even after replacement and distinguishes equal copies',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        const port = yield* listenForApi(token, files.database, {
          blobs: files.blobs,
        })
        const client = apiClient(port, token)
        const detail = yield* client.task('issue-to-pr#1')
        assert.equal(
          detail.files.find((file) => file.path === 'clip')?.cursor,
          files.replacement,
        )
        const tags: string[] = []
        for (const cursor of [
          files.first,
          files.copy,
          files.replacement,
          files.first,
        ]) {
          const file = yield* client.download(files.id, cursor)
          const expected =
            cursor === files.replacement ? new Uint8Array() : files.bytes
          assert.equal(file.size, expected.length)
          if (expected.length) assert.equal(file.digest, files.digest)
          assert.deepStrictEqual(
            Buffer.concat(yield* Stream.runCollect(file.bytes)),
            Buffer.from(expected),
          )
          tags.push(file.etag)
        }
        assert.equal(tags[0], tags[3])
        assert.equal(new Set(tags).size, 3)
        const short = yield* client.download('issue-to-pr#1', files.first)
        assert.equal(short.task, files.id)
        assert.equal(short.etag, tags[0])
        assert.deepStrictEqual(
          Buffer.concat(yield* Stream.runCollect(short.bytes)),
          Buffer.from(files.bytes),
        )
        assert.isTrue((yield* client.verify(files.id, detail.head)).fits)
      }),
    ),
)

it.effect(
  'removal interrupts stalled reads without locking the task or removing equal bytes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        let stalled = true
        const port = yield* listenForApi(token, files.database, {
          blobs: {
            ...files.blobs,
            read: (task, digest) =>
              stalled
                ? Effect.succeed(
                    Stream.concat(
                      Stream.succeed(files.bytes.slice(0, 1)),
                      Stream.never,
                    ),
                  )
                : files.blobs.read(task, digest),
          },
        })
        const client = apiClient(port, token)
        const file = yield* client.download(files.id, files.first)
        yield* removePayload(files.id, files.first, 'Removed.', alice)
        stalled = false
        const denied = yield* Effect.flip(
          client.download(files.id, files.first),
        )
        assert.equal(denied._tag, 'ApiError')
        if (denied._tag === 'ApiError')
          assert.equal(denied.error.code, 'file_removed')
        const copy = yield* client.download(files.id, files.copy)
        yield* Stream.runDrain(copy.bytes)
        assert.equal(
          (yield* Effect.flip(Stream.runDrain(file.bytes)))._tag,
          'IntegrityError',
        )
      }),
    ),
)

it.effect(
  'streams a binary file larger than the MCP limit from local storage',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, database } = yield* recording
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-download-'))),
          (dir) =>
            Effect.promise(() => rm(dir, { recursive: true, force: true })),
        )
        const blobs = localBlobs(root)
        const chunk = new Uint8Array(256 * 1024).fill(255)
        const size = chunk.length * 33
        const digest = yield* blobs.put(
          id,
          Stream.fromIterable(Array<Uint8Array>(33).fill(chunk)),
        )
        const { cursor } = yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: { stage: 'record', path: 'audio.raw', size, digest },
          }),
        )
        const port = yield* listenForApi(token, database, { blobs })
        const file = yield* apiClient(port, token).download(id, cursor)
        assert.equal(file.digest, digest)
        let length = 0
        yield* Stream.runForEach(file.bytes, (part) =>
          Effect.sync(() => {
            assert.isBelow(part.length, size)
            length += part.length
          }),
        )
        assert.equal(length, size)
      }),
    ),
)

it.effect(
  'refuses malformed, foreign, non-file and unavailable versions before streaming',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        const other = yield* createTask(newTask(files.project))
        const link = yield* withTask(files.id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: { url: 'https://example.org' },
          }),
        )
        let stored: Uint8Array | undefined = new Uint8Array(5)
        const app = apiRoutes(4321, token, files.database, {
          blobs: {
            ...files.blobs,
            read: () => Effect.succeed(stored && Stream.succeed(stored)),
          },
        })
        const head = yield* Effect.promise(async () =>
          app.request(`/tasks/${files.id}/files/${files.first}`, {
            method: 'HEAD',
            headers: {
              host: '127.0.0.1:4321',
              authorization: `Bearer ${token}`,
            },
          }),
        )
        assert.equal(head.status, 405)
        const check = Effect.fnUntraced(function* (
          task: string,
          cursor: string,
          status: number,
          code: string,
          credential = token,
        ) {
          const response = yield* Effect.promise(async () =>
            app.request(`/tasks/${task}/files/${cursor}`, {
              headers: {
                host: '127.0.0.1:4321',
                authorization: `Bearer ${credential}`,
              },
            }),
          )
          assert.equal(response.status, status)
          assert.equal(
            (yield* Effect.promise(() => response.json())).error.code,
            code,
          )
        })
        yield* check(files.id, files.first, 401, 'unauthorized', 'wrong')
        for (const selector of [
          'url=https://example.org',
          `digest=${files.digest}`,
        ])
          yield* check(
            files.id,
            `${files.first}?${selector}`,
            422,
            'invalid_input',
          )
        yield* check(files.id, files.digest, 400, 'invalid_cursor')
        yield* check(files.id, 'bad', 400, 'invalid_cursor')
        yield* check('missing', files.first, 404, 'not_found')
        yield* check(other.id, files.first, 404, 'file_not_found')
        yield* check(files.id, link.cursor, 404, 'file_not_found')
        // The bytes exist, but the attachment transaction rolled back.
        const rolledBack = yield* Effect.flip(
          withTask(files.id, ({ append }) =>
            append({
              type: 'artifact.added',
              actor: alice,
              payload: {
                path: 'lost',
                stage: 'record',
                digest: files.digest,
                size: files.bytes.length,
              },
            }).pipe(Effect.flatMap(({ cursor }) => Effect.fail(cursor))),
          ),
        )
        if (typeof rolledBack !== 'string') return yield* rolledBack
        yield* check(files.id, rolledBack, 404, 'file_not_found')
        yield* check(files.id, files.first, 500, 'file_integrity_error')
        stored = undefined
        yield* check(files.id, files.first, 503, 'file_unavailable')
      }),
    ),
)

it.effect(
  'storage returning extra bytes after the declared size never releases the last chunk',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        const prefix = files.bytes.slice(0, 2)
        const app = apiRoutes(4321, token, files.database, {
          blobs: {
            ...files.blobs,
            read: () =>
              Effect.succeed(
                Stream.fromIterable([
                  prefix,
                  files.bytes.slice(2),
                  Uint8Array.of(42),
                ]),
              ),
          },
        })
        const response = yield* Effect.promise(async () =>
          app.request(`/tasks/${files.id}/files/${files.first}`, {
            headers: {
              host: '127.0.0.1:4321',
              authorization: `Bearer ${token}`,
            },
          }),
        )
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('content-length'), '5')
        const reader = response.body?.getReader()
        assert.isDefined(reader)
        assert.deepStrictEqual(
          (yield* Effect.promise(() => reader.read())).value,
          prefix,
        )
        yield* Effect.flip(Effect.tryPromise(() => reader.read()))
      }),
    ),
)

it.effect(
  'the client receives a length above 32 bits before the body completes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, database, blobs, digest } = yield* recording
        const size = 5 * 1024 ** 3 + 1
        const { cursor } = yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: { stage: 'record', path: 'large.bin', size, digest },
          }),
        )
        const port = yield* listenForApi(token, database, {
          blobs: {
            ...blobs,
            read: () =>
              Effect.succeed(
                Stream.concat(Stream.succeed(Uint8Array.of(0)), Stream.never),
              ),
          },
        })
        const file = yield* apiClient(port, token).download(id, cursor)
        assert.equal(file.size, 5368709121)
      }),
    ),
)

it.effect(
  'storage waits for demand and closes on cancellation during the next read',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        const closed = Promise.withResolvers<void>()
        const next = Promise.withResolvers<void>()
        let pulls = 0
        const app = apiRoutes(4321, token, files.database, {
          blobs: {
            ...files.blobs,
            read: () =>
              Effect.acquireRelease(
                Effect.succeed(
                  Stream.fromEffectRepeat(
                    Effect.suspend(() => {
                      if (++pulls === 1)
                        return Effect.succeed(files.bytes.slice(0, 1))
                      next.resolve()
                      return Effect.never
                    }),
                  ),
                ),
                () => Effect.sync(() => closed.resolve()),
              ),
          },
        })
        const response = yield* Effect.promise(async () =>
          app.request(`/tasks/${files.id}/files/${files.first}`, {
            headers: {
              host: '127.0.0.1:4321',
              authorization: `Bearer ${token}`,
            },
          }),
        )
        const reader = response.body?.getReader()
        assert.isDefined(reader)
        yield* createTask(newTask(files.project))
        assert.equal(pulls, 1)
        assert.isFalse((yield* Effect.promise(() => reader.read())).done)
        yield* Effect.promise(() => next.promise)
        yield* Effect.promise(() => reader.cancel())
        yield* Effect.promise(() => closed.promise)
      }),
    ),
)

it.effect(
  'eight open downloads leave health available and disconnect releases all eight slots',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* recording
        const released = Promise.withResolvers<void>()
        let closed = 0
        const port = yield* listenForApi(token, files.database, {
          blobs: {
            ...files.blobs,
            read: () =>
              Effect.acquireRelease(
                Effect.succeed(
                  Stream.concat(
                    Stream.succeed(files.bytes.slice(0, 1)),
                    Stream.never,
                  ),
                ),
                () =>
                  Effect.sync(() => {
                    if (++closed === 8) released.resolve()
                  }),
              ),
          },
        })
        const client = apiClient(port, token)
        const full = Effect.forEach(Array.from({ length: 8 }), () =>
          client.download(files.id, files.first),
        )
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* full
            const response = yield* Effect.promise(() =>
              fetch(
                `http://127.0.0.1:${port}/tasks/${files.id}/files/${files.first}`,
                { headers: { authorization: `Bearer ${token}` } },
              ),
            )
            assert.equal(response.status, 503)
            assert.equal(response.headers.get('retry-after'), '1')
            assert.equal(
              (yield* Effect.promise(() => response.json())).error.code,
              'capacity_exceeded',
            )
            assert.isTrue((yield* client.health).ok)
            assert.equal(closed, 0)
          }),
        )
        yield* Effect.promise(() => released.promise)
        yield* Effect.scoped(full)
      }),
    ),
)
