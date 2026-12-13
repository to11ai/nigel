import { randomUUID } from 'node:crypto'
import fs, { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, vi } from 'vitest'
import { fileActions } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { claimOf, createProjectAndTask, newTask } from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { alice, withStore } from '../helpers/store.ts'

const folder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-blobs-'))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
)

afterEach(() => {
  vi.restoreAllMocks()
})

it.effect(
  'the runner sweeps at startup and retries a failed unlink on the next pass',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const blobs = localBlobs(yield* folder)
        const { task } = yield* createProjectAndTask
        yield* claimOf(task)
        const digest = yield* blobs.put(task, Stream.succeed(Uint8Array.of(1)))
        const passes = yield* Queue.unbounded<void>()
        vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('busy'))
        const { stop } = yield* runWithFakes([], {
          blobs: {
            ...blobs,
            recover: (actions) =>
              Effect.andThen(
                blobs.recover(actions),
                Queue.offer(passes, undefined),
              ).pipe(Effect.asVoid),
          },
        })
        yield* Queue.take(passes)
        assert.isDefined(yield* blobs.read(task, digest))
        yield* TestClock.adjust('5 minutes')
        yield* Queue.take(passes)
        assert.isUndefined(yield* blobs.read(task, digest))
        yield* stop
      }),
    ),
)

it.effect(
  'a busy transfer keeps its private name while recovery cleans another task',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const blobs = localBlobs(yield* folder)
        const { project, task } = yield* createProjectAndTask
        const { id } = yield* createTask(newTask(project))
        const actions = yield* fileActions
        const source = Stream.succeed(Uint8Array.of(1))
        const digest = yield* blobs.put(id, source)
        const started = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const transfer = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const promoted = yield* actions.publish(task, blobs.delete)
              return yield* blobs.put(
                task,
                source.pipe(
                  Stream.tap(() =>
                    Effect.andThen(
                      Deferred.succeed(started, undefined),
                      Deferred.await(resume),
                    ),
                  ),
                ),
                promoted,
              )
            }),
          ),
        )
        yield* Deferred.await(started)
        yield* blobs.recover(actions)
        assert.isUndefined(yield* blobs.read(id, digest))
        yield* Deferred.succeed(resume, undefined)
        assert.strictEqual(yield* Fiber.join(transfer), digest)
      }),
    ),
)

const publication = Effect.gen(function* () {
  const blobs = localBlobs(yield* folder)
  const { project, task } = yield* createProjectAndTask
  const attempt = yield* claimOf(task)
  const actions = yield* fileActions
  const attach = (id: string, path: string, digest: string) =>
    callTool({
      ...attempt,
      id,
      tool: 'add_artifact',
      arguments: { path },
      file: { digest, size: 1 },
    })
  const prior = Stream.succeed(Uint8Array.of(2))
  const old = yield* blobs.put(task, prior)
  yield* attach('old', 'a', old)
  const first = (yield* readThread(yield* Database, task)).at(-1)
  assert.isDefined(first)
  return { blobs, project, task, actions, attach, prior, old, first }
})

it.effect(
  'recovery holds the permit through unlink but releases the task lock before disk work',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { blobs, project, task, actions, attach, first } =
          yield* publication
        const { id } = yield* createTask(newTask(project))
        const source = Stream.succeed(Uint8Array.of(1))
        const digest = yield* blobs.put(task, source)
        const started = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args) => {
          started.resolve()
          await resume.promise
          await rm(...args)
        })
        const sweep = yield* Effect.forkChild(blobs.recover(actions))
        yield* Effect.promise(() => started.promise)
        const publish = (target: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const promoted = yield* actions.publish(target, blobs.delete)
              yield* blobs.put(target, source, promoted)
              if (target === task) yield* attach('fresh', 'a', digest)
            }),
          )
        const writer = yield* Effect.forkChild(publish(task), {
          startImmediately: true,
        })
        try {
          yield* removePayload(task, first.cursor, 'Private.', alice)
          yield* publish(id)
          assert.isUndefined(writer.pollUnsafe())
        } finally {
          resume.resolve()
        }
        yield* Fiber.join(sweep)
        yield* Fiber.join(writer)
        yield* attach('second', 'b', digest)
        const second = (yield* readThread(yield* Database, task)).at(-1)
        assert.isDefined(second)
        yield* attach(
          'replacement',
          'a',
          yield* blobs.put(task, Stream.succeed(Uint8Array.of(3))),
        )
        yield* blobs.recover(actions)
        assert.isDefined(yield* blobs.read(task, digest))
        yield* removePayload(task, second.cursor, 'Private.', alice)
        yield* blobs.recover(actions)
        assert.isDefined(yield* blobs.read(task, digest))
      }),
    ),
)

it.effect(
  'recovery leaves a queued delete to its worker and protects a fresh publication',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { blobs, task, actions, attach, first, old, prior } =
          yield* publication
        yield* removePayload(task, first.cursor, 'Private.', alice)
        yield* blobs.recover(actions)
        assert.isDefined(yield* blobs.read(task, old))
        const checked = yield* Deferred.make<void>()
        const proceed = yield* Deferred.make<void>()
        const worker = yield* Effect.forkChild(
          actions.deleteFileStep((id, key) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(checked, undefined)
              yield* Deferred.await(proceed)
              yield* blobs.delete(id, key)
            }),
          ),
        )
        yield* Deferred.await(checked)
        const again = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const promoted = yield* actions.publish(task, blobs.delete)
              yield* blobs.put(task, prior, promoted)
              yield* attach('again', 'c', old)
            }),
          ),
          { startImmediately: true },
        )
        yield* blobs.recover(actions)
        assert.isUndefined(again.pollUnsafe())
        yield* Deferred.succeed(proceed, undefined)
        assert.isTrue(yield* Fiber.join(worker))
        yield* Fiber.join(again)
        yield* blobs.recover(actions)
        assert.isDefined(yield* blobs.read(task, old))
      }),
    ),
)

it.effect(
  'restart reclaims partial and unattached files only after checking the thread',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const root = yield* folder
        const { project, task } = yield* createProjectAndTask
        const attempt = yield* claimOf(task)
        const { id } = yield* createTask(newTask(project))
        const blobs = localBlobs(root)
        const source = Stream.succeed(Uint8Array.of(7))
        const digest = yield* blobs.put(task, source)
        const api = yield* losing(yield* inProcess, [
          { call: 'callTool', when: 'after' },
        ])
        const lost = yield* Effect.flip(
          api.callTool({
            ...attempt,
            tool: 'add_artifact',
            id: 'first',
            arguments: { path: 'out' },
            file: { digest, size: 1 },
          }),
        )
        if (lost._tag !== 'NoAnswerError') return yield* Effect.fail(lost)
        assert.include(lost.message, 'callTool after')
        yield* blobs.put(id, source)
        const partial = join(root, id, randomUUID())
        yield* Effect.promise(() => fs.writeFile(partial, 'partial'))
        const restarted = localBlobs(root)
        const db = yield* Database
        const unavailable = yield* fileActions.pipe(
          Effect.provideService(Database, {
            ...db,
            transaction: () => Effect.fail(lost),
          }),
        )
        yield* restarted.recover(unavailable)
        assert.isDefined(yield* restarted.read(task, digest))
        assert.isDefined(yield* restarted.read(id, digest))
        const actions = yield* fileActions
        yield* restarted.recover(actions)
        yield* restarted.recover(actions)
        assert.deepStrictEqual(
          yield* Effect.promise(() => fs.readdir(join(root, id))),
          [],
        )
        const kept = yield* restarted.read(task, digest)
        assert.isDefined(kept)
        assert.deepStrictEqual(
          Buffer.concat(yield* Stream.runCollect(kept)),
          Buffer.from([7]),
        )
      }),
    ),
)
