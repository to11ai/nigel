import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { captureTranscript } from '../../src/runner/capture.ts'
import { maskerOf } from '../../src/runner/step.ts'
import {
  localTranscripts,
  memoryTranscripts,
} from '../../src/runner/transcripts.ts'

it.effect('keeps a leading surrogate pair when only that character fits', () =>
  Effect.gen(function* () {
    const raw = Stream.make(Buffer.from(`🙂${'x'.repeat(94)}`))
    const bytes = yield* captureTranscript(raw, maskerOf([]), 63)
    const object = Buffer.concat(yield* Stream.runCollect(bytes))
    assert.isAtMost(object.length, 63)
    assert.strictEqual(
      gunzipSync(object).toString(),
      '🙂\n[Remaining transcript left out]\n',
    )
  }),
)

it.effect(
  'caps compressed bytes and finishes the same stream with a last line',
  () =>
    Effect.gen(function* () {
      const prefix = '🙂'.repeat(32768)
      const raw = Stream.make(
        Buffer.from(prefix),
        Buffer.from(
          Array.from({ length: 50000 }, (_, i) => String(i)).join(','),
        ),
      )
      const bytes = yield* captureTranscript(raw, maskerOf([]), 512)
      const object = Buffer.concat(yield* Stream.runCollect(bytes))
      assert.isAtMost(object.length, 512)
      const text = gunzipSync(object).toString()
      assert.isTrue(text.startsWith(prefix))
      assert.isTrue(text.endsWith('\n[Remaining transcript left out]\n'))
      assert.notInclude(text, '49999')
    }),
)

it.effect(
  'lists only attempts, stores private bytes and tolerates a repeated delete',
  () =>
    Effect.gen(function* () {
      const folder = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-transcripts-'))),
        (dir) =>
          Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      const run = 'run_01m904g9m0fparxt416r4hcvva'
      const first = { run, attempt: 1 }
      const next = { run, attempt: 2 }
      const local = localTranscripts(folder)
      for (const store of [local, memoryTranscripts()]) {
        yield* store.put(
          first,
          Stream.make(Uint8Array.of(1), Uint8Array.of(0, 255)),
        )
        if (store === local)
          yield* Effect.promise(async () => {
            const names = await readdir(folder)
            assert.lengthOf(names, 1)
            const path = join(folder, String(names[0]))
            assert.strictEqual((await stat(path)).mode & 0o777, 0o600)
            assert.deepStrictEqual([...(await readFile(path))], [1, 0, 255])
            await writeFile(`${path}.other`, '')
          })
        yield* store.put(next, Stream.empty)
        yield* store.delete(next)
        yield* store.delete(next)
        assert.deepStrictEqual(yield* store.list(), [first])
        yield* store.delete(first)
        assert.deepStrictEqual(yield* store.list(), [])
      }
    }),
)
