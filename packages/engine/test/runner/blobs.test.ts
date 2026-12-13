import { hash } from 'node:crypto'
import fs, { type FileHandle, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { afterEach, vi } from 'vitest'
import { localBlobs } from '../../src/runner/blobs.ts'
import { memoryBlobs } from '../helpers/blobs.ts'

const folder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-blobs-'))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
)
const task = 'tsk_01m904g9m0fparxt416r4hcvva'
const other = 'tsk_01m904g9m0fparxt416r4hcvvb'

afterEach(() => {
  vi.restoreAllMocks()
})

function onNextOpen(inspect: (file: FileHandle) => void) {
  const open = fs.open
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args)
    inspect(file)
    return file
  })
}

it.effect('an interrupt waits for promotion of the synchronized file', () =>
  Effect.gen(function* () {
    const root = yield* folder
    const blobs = localBlobs(root)
    const bytes = Uint8Array.of(255, 0, 17)
    const digest = hash('sha256', bytes)
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let synced = false
    onNextOpen((file) => {
      const sync = file.sync.bind(file)
      vi.spyOn(file, 'sync').mockImplementationOnce(async () => {
        await sync()
        synced = true
      })
    })
    const link = fs.link
    vi.spyOn(fs, 'link').mockImplementationOnce(async (...args) => {
      started.resolve()
      await resume.promise
      await link(...args)
    })
    const promoted: string[] = []
    const writer = yield* Effect.forkChild(
      blobs.put(task, Stream.succeed(bytes), (digest) => promoted.push(digest)),
    )
    yield* Effect.promise(() => started.promise)
    try {
      assert.isTrue(synced)
      yield* Effect.forkChild(Fiber.interrupt(writer), {
        startImmediately: true,
      })
      assert.isUndefined(yield* blobs.read(task, digest))
      assert.isUndefined(writer.pollUnsafe())
    } finally {
      resume.resolve()
    }
    yield* Fiber.await(writer)
    assert.deepStrictEqual(promoted, [digest])
    assert.deepStrictEqual(
      yield* Effect.promise(() => fs.readdir(join(root, task))),
      [digest],
    )
    const stream = yield* blobs.read(task, digest)
    assert.isDefined(stream)
    assert.deepStrictEqual(yield* Stream.runCollect(stream), [bytes])
  }),
)

it.effect(
  'a paused reader pulls one chunk and releases its file on interruption',
  () =>
    Effect.gen(function* () {
      const blobs = localBlobs(yield* folder)
      const digest = yield* blobs.put(
        task,
        Stream.succeed(new Uint8Array(1024 * 1024)),
      )
      let reads = () => 0
      let handle: FileHandle | undefined
      onNextOpen((file) => {
        handle = file
        const read = vi.spyOn(file, 'read')
        reads = () => read.mock.calls.length
      })
      const paused = yield* Deferred.make<void>()
      const reader = yield* Effect.forkChild(
        Effect.gen(function* () {
          const stream = yield* blobs.read(task, digest)
          assert.isDefined(stream)
          yield* Stream.runForEach(stream, () =>
            Deferred.succeed(paused, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
          )
        }).pipe(Effect.scoped),
      )
      yield* Deferred.await(paused)
      yield* Fiber.interrupt(reader)
      assert.strictEqual(reads(), 1)
      assert.strictEqual(handle?.fd, -1)
    }),
)

it.effect('concurrent writers reuse the complete private copy', () =>
  Effect.gen(function* () {
    const root = yield* folder
    const blobs = localBlobs(root)
    const put = blobs.put(task, Stream.succeed(Uint8Array.of(0, 255)))
    const digest = yield* put
    const dir = join(root, task)
    const info = Effect.promise(() => fs.stat(join(dir, digest)))
    const first = yield* info
    assert.strictEqual(first.mode & 0o777, 0o600)
    assert.deepStrictEqual(yield* Effect.all([put, put], { concurrency: 2 }), [
      digest,
      digest,
    ])
    assert.strictEqual((yield* info).ino, first.ino)
    assert.deepStrictEqual(yield* Effect.promise(() => fs.readdir(dir)), [
      digest,
    ])
  }),
)

it.effect('interruption between chunks leaves no partial file', () =>
  Effect.gen(function* () {
    const root = yield* folder
    const blobs = localBlobs(root)
    const ready = yield* Deferred.make<void>()
    const bytes = Uint8Array.of(0, 255)
    const source = Stream.concat(
      Stream.succeed(bytes),
      Stream.fromEffect(
        Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
      ),
    )
    const writer = yield* Effect.forkChild(blobs.put(task, source))
    yield* Deferred.await(ready)
    assert.isUndefined(yield* blobs.read(task, hash('sha256', bytes)))
    yield* Fiber.interrupt(writer)
    assert.deepStrictEqual(
      yield* Effect.promise(() => fs.readdir(join(root, task))),
      [],
    )
  }),
)

it.effect(
  'a full disk on the second write leaves the previous copy intact',
  () =>
    Effect.gen(function* () {
      const root = yield* folder
      const blobs = localBlobs(root)
      const bytes = Uint8Array.of(255)
      const source = Stream.make(bytes, bytes)
      const digest = yield* blobs.put(task, source)
      onNextOpen((file) => {
        const write = file.writeFile.bind(file)
        vi.spyOn(file, 'writeFile')
          .mockImplementationOnce(write)
          .mockRejectedValueOnce(
            Object.assign(new Error('full'), { code: 'ENOSPC' }),
          )
      })
      const error = yield* Effect.flip(blobs.put(task, source))
      assert.strictEqual(error.code, 'ENOSPC')
      assert.deepStrictEqual(
        yield* Effect.promise(() => fs.readdir(join(root, task))),
        [digest],
      )
      const stream = yield* blobs.read(task, digest)
      assert.isDefined(stream)
      assert.deepStrictEqual(yield* Stream.runCollect(stream), [
        Uint8Array.of(255, 255),
      ])
    }),
)

it.effect('hashes uneven input and reads on demand in 256 KiB chunks', () =>
  Effect.gen(function* () {
    const blobs = localBlobs(yield* folder)
    const size = 256 * 1024
    const bytes = Uint8Array.from({ length: size * 2 + 7 }, (_, i) => i % 251)
    for (const data of [new Uint8Array(), bytes]) {
      const source =
        data.length === 0
          ? Stream.empty
          : Stream.make(data.subarray(0, 17), data.subarray(17))
      const digest = yield* blobs.put(task, source)
      assert.strictEqual(digest, hash('sha256', data))
      const stream = yield* blobs.read(task, digest)
      assert.isDefined(stream)
      const chunks = yield* Stream.runCollect(stream)
      assert.deepStrictEqual(
        chunks.map((chunk) => chunk.length),
        data.length ? [size, size, 7] : [],
      )
      assert.isTrue(Buffer.concat(chunks).equals(data))
    }
  }),
)

it.effect(
  'stores binary files once per task and deletes only that task’s copy',
  () =>
    Effect.gen(function* () {
      const digest =
        '47ffa3ea45a70b8a41c2c0825df323c00a8b7a01c1ea06083cc41dddcc001123'
      for (const blobs of [localBlobs(yield* folder), memoryBlobs()]) {
        const bytes = Uint8Array.of(0, 255, 1)
        const source = Stream.succeed(bytes)
        assert.strictEqual(yield* blobs.put(task, source), digest)
        yield* blobs.put(task, source)
        yield* blobs.put(other, source)
        bytes.fill(0)
        const read = Effect.fnUntraced(function* (id: string) {
          const stream = yield* blobs.read(id, digest)
          assert.isDefined(stream)
          const [copy] = yield* Stream.runCollect(stream)
          assert.isDefined(copy)
          assert.deepStrictEqual(Array.from(copy), [0, 255, 1])
          copy.fill(0)
        })
        yield* read(task)
        yield* read(task)
        yield* blobs.delete(task, digest)
        yield* blobs.delete(task, digest)
        assert.isUndefined(yield* blobs.read(task, digest))
        yield* read(other)
      }
    }),
)
