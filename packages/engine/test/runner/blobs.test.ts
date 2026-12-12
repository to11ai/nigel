import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { localBlobs } from '../../src/runner/blobs.ts'
import { memoryBlobs } from '../helpers/blobs.ts'

it.effect(
  'stores binary files once per task and deletes only that task’s copy',
  () =>
    Effect.gen(function* () {
      const folder = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-blobs-'))),
        (dir) =>
          Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      const task = 'tsk_01m904g9m0fparxt416r4hcvva'
      const other = 'tsk_01m904g9m0fparxt416r4hcvvb'
      const digest =
        '47ffa3ea45a70b8a41c2c0825df323c00a8b7a01c1ea06083cc41dddcc001123'
      const local = localBlobs(folder)
      const writing = yield* Effect.forkChild(
        local.put(task, Uint8Array.of(0, 255, 1)),
        { startImmediately: true },
      )
      yield* Fiber.interrupt(writing)
      assert.isDefined(yield* local.read(task, digest))
      yield* local.delete(task, digest)
      for (const blobs of [localBlobs(folder), memoryBlobs()]) {
        const bytes = Uint8Array.of(0, 255, 1)
        assert.strictEqual(yield* blobs.put(task, bytes), digest)
        yield* blobs.put(task, bytes)
        yield* blobs.put(other, bytes)
        bytes.fill(0)
        const copy = yield* blobs.read(task, digest)
        assert.deepStrictEqual(Array.from(copy ?? []), [0, 255, 1])
        copy?.fill(0)
        assert.deepStrictEqual(
          Array.from((yield* blobs.read(task, digest)) ?? []),
          [0, 255, 1],
        )
        yield* blobs.delete(task, digest)
        yield* blobs.delete(task, digest)
        assert.isUndefined(yield* blobs.read(task, digest))
        assert.deepStrictEqual(
          Array.from((yield* blobs.read(other, digest)) ?? []),
          [0, 255, 1],
        )
      }
    }),
)
