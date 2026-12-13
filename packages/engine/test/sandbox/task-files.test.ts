import {
  appendFileSync,
  linkSync,
  readdirSync,
  symlinkSync,
  truncateSync,
} from 'node:fs'
import fs, { mkdtemp, rename, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { vi } from 'vitest'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

const local = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  )
  return yield* localSandboxProvider({ root })
})

const path = 'clips/recording.mov'
const chunk = 256 * 1024
const recording = Uint8Array.from({ length: 2 * chunk + 17 }, (_, i) => i % 251)

for (const [name, provider] of Object.entries({
  fake: fakeSandboxProvider({
    name: 'fake',
    answer: () => ({ link: 'target' }),
  }),
  local,
})) {
  const create = Effect.flatMap(provider, (p) => p.create({ id: 'transfer' }))
  it.effect(`${name} prepares an empty handoff separate from setup files`, () =>
    Effect.gen(function* () {
      const box = yield* create
      yield* box.writeFile(path, Uint8Array.of(1))
      const folder = yield* box.prepareTaskFiles
      assert.isTrue(yield* box.exists(folder.path))
      assert.isAtLeast(folder.availableBytes, recording.length)
      yield* folder.writeTaskFile(
        path,
        Stream.succeed(recording),
        recording.length,
      )
      const collision = yield* Effect.flip(
        folder.writeTaskFile(path, Stream.empty, 0),
      )
      assert.strictEqual(collision.reason, 'already_exists')
      assert.deepStrictEqual(
        yield* box.readFile(`${folder.path}/${path}`, recording.length),
        recording,
      )
      assert.deepStrictEqual(yield* box.readFile(path, 1), Uint8Array.of(1))
    }),
  )
  it.effect(`${name} checks sandbox lifetime on the EOF pull`, () =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* Scope.provide(create, scope)
      yield* box.writeFile(path, Uint8Array.of(1))
      yield* box.writeFile('empty', new Uint8Array())
      const empty = yield* Stream.toPull(box.readTaskFile('empty', 0))
      const read = Stream.runForEach(box.readTaskFile(path, 1), () =>
        Scope.close(scope, Exit.void),
      )
      assert.strictEqual((yield* Effect.flip(read)).reason, 'ended')
      assert.propertyVal(yield* Effect.flip(empty), 'reason', 'ended')
    }),
  )

  it.effect(
    `${name} stops a reader when its sandbox closes between pulls`,
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(yield* Effect.scope)
        const box = yield* Scope.provide(create, scope)
        yield* box.writeFile(path, recording)
        const read = Stream.runForEach(
          box.readTaskFile(path, recording.length),
          () => Scope.close(scope, Exit.void),
        )
        assert.strictEqual((yield* Effect.flip(read)).reason, 'ended')
      }),
  )

  it.effect(
    `${name} confines both directions to regular files at task paths`,
    () =>
      Effect.gen(function* () {
        const box = yield* create
        yield* box.writeFile(path, Uint8Array.of(9))
        if (name === 'fake') {
          const command = yield* box.spawn(['link'], {
            env: { NIGEL_RESULT_FILE: 'link' },
          })
          yield* command.end
        } else {
          symlinkSync(box.home, join(box.workspace, 'link'))
          linkSync(join(box.workspace, path), join(box.workspace, 'alias'))
        }
        const longest = `${'é'.repeat(124)}/${'a'.repeat(251)}`
        yield* box.writeTaskFile(longest, Stream.empty, 0)
        yield* Stream.runDrain(box.readTaskFile(longest, 0))
        for (const bad of [
          `${box.home}/file`,
          '../file',
          'clips/../file',
          'a//b',
          './file',
          'C:/file',
          'a\\b',
          'a\0b',
          `${longest}x`,
          'clips',
          'link',
          'link/file',
          ...(name === 'local' ? ['alias'] : []),
        ]) {
          const reason = ['clips', 'link', 'link/file', 'alias'].includes(bad)
            ? 'not_a_file'
            : 'outside'
          const read = yield* Effect.flip(
            Stream.runDrain(box.readTaskFile(bad, 1)),
          )
          const write = yield* Effect.flip(
            box.writeTaskFile(bad, Stream.empty, 0),
          )
          assert.strictEqual(read.reason, reason, bad)
          assert.strictEqual(write.reason, reason, bad)
        }
      }),
  )

  it.effect(
    `${name} releases a paused reader and an interrupted replacement`,
    () =>
      Effect.gen(function* () {
        const box = yield* create
        yield* box.writeFile(path, recording)
        const before =
          name === 'local' ? readdirSync(dirname(box.workspace)) : []
        const reading = yield* Deferred.make<void>()
        const reader = yield* Effect.forkChild(
          Stream.runForEach(box.readTaskFile(path, recording.length), (part) =>
            Effect.gen(function* () {
              assert.strictEqual(part.length, chunk)
              yield* Deferred.succeed(reading, undefined)
              return yield* Effect.never
            }),
          ),
        )
        yield* Deferred.await(reading)
        yield* Fiber.interrupt(reader)
        const writing = yield* Deferred.make<void>()
        const source = Stream.concat(
          Stream.succeed(Uint8Array.of(3)),
          Stream.fromEffect(
            Effect.andThen(Deferred.succeed(writing, undefined), Effect.never),
          ),
        )
        const writer = yield* Effect.forkChild(
          box.writeTaskFile(path, source, 2),
        )
        yield* Deferred.await(writing)
        assert.isTrue(
          Buffer.from(yield* box.readFile(path, recording.length)).equals(
            recording,
          ),
        )
        yield* Fiber.interrupt(writer)
        assert.isTrue(
          Buffer.from(yield* box.readFile(path, recording.length)).equals(
            recording,
          ),
        )
        if (name === 'local')
          assert.deepStrictEqual(readdirSync(dirname(box.workspace)), before)
        yield* box.writeTaskFile(path, Stream.empty, 0)
      }),
  )

  it.effect(
    `${name} propagates source failure without reserving the declared length`,
    () =>
      Effect.gen(function* () {
        const box = yield* create
        const source = Stream.concat(
          Stream.succeed(Uint8Array.of(1)),
          Stream.fail('lost'),
        )
        const failure = yield* Effect.flip(
          box.writeTaskFile(path, source, Number.MAX_SAFE_INTEGER),
        )
        assert.strictEqual(failure, 'lost')
        assert.isFalse(yield* box.exists(path))
      }),
  )

  it.effect(`${name} streams binary and empty task files`, () =>
    Effect.gen(function* () {
      const box = yield* create
      const source = Stream.make(
        recording.subarray(0, 11),
        recording.subarray(11),
      )
      yield* box.writeTaskFile(path, source, recording.length)
      const parts = yield* Stream.runCollect(
        box.readTaskFile(path, recording.length),
      )
      assert.deepStrictEqual(
        parts.map((part) => part.length),
        [chunk, chunk, 17],
      )
      assert.isTrue(Buffer.concat(parts).equals(recording))
      yield* box.writeTaskFile(path, Stream.empty, 0)
      assert.deepStrictEqual(
        yield* Stream.runCollect(box.readTaskFile(path, 0)),
        [],
      )
      assert.isTrue(yield* box.exists(path))
    }),
  )

  it.effect(
    `${name} rejects a short or oversized restoration before replacement`,
    () =>
      Effect.gen(function* () {
        const box = yield* create
        const original = Uint8Array.of(9)
        yield* box.writeFile(path, original)
        for (const expected of [4, 2]) {
          const source = Stream.make(Uint8Array.of(1), Uint8Array.of(2, 3))
          const error = yield* Effect.flip(
            box.writeTaskFile(path, source, expected),
          )
          assert.strictEqual(
            error.reason,
            expected === 4 ? 'short_read' : 'too_large',
          )
          assert.deepStrictEqual(yield* box.readFile(path, 1), original)
        }
      }),
  )
}

it.effect(
  'local reads the opened file when its path is replaced before stat',
  () =>
    Effect.gen(function* () {
      const provider = yield* local
      const box = yield* provider.create({ id: 'snapshot' })
      yield* box.writeFile(path, Uint8Array.of(1))
      yield* box.writeFile('next', Uint8Array.of(2))
      const { open } = fs
      const swap = vi
        .spyOn(fs, 'open')
        .mockImplementationOnce(async (name, flags, mode) => {
          const handle = await open(name, flags, mode)
          await rename(join(box.workspace, 'next'), join(box.workspace, path))
          return handle
        })
      syncBuiltinESMExports()
      try {
        assert.deepStrictEqual(
          yield* Stream.runCollect(box.readTaskFile(path, 1)),
          [Uint8Array.of(1)],
        )
        assert.deepStrictEqual(yield* box.readFile(path, 1), Uint8Array.of(2))
      } finally {
        swap.mockRestore()
        syncBuiltinESMExports()
      }
    }),
)

it.effect('local honors interruption during the final destination check', () =>
  Effect.gen(function* () {
    const provider = yield* local
    const box = yield* provider.create({ id: 'replace' })
    const original = Uint8Array.of(1)
    yield* box.writeFile(path, original)
    const { lstat } = fs
    const check = vi.spyOn(fs, 'lstat')
    syncBuiltinESMExports()
    try {
      const source = Stream.fromEffect(
        Effect.sync((): Uint8Array => {
          check.mockImplementationOnce(async (name) => {
            writer.interruptUnsafe()
            return lstat(name)
          })
          return Uint8Array.of(2)
        }),
      )
      const writer = yield* Effect.forkChild(box.writeTaskFile(path, source, 1))
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(writer)))
      assert.deepStrictEqual(yield* box.readFile(path, 1), original)
    } finally {
      check.mockRestore()
      syncBuiltinESMExports()
    }
  }),
)

for (const change of ['grow', 'shrink']) {
  it.effect(
    `local counts bytes when a file starts to ${change} during a read`,
    () =>
      Effect.gen(function* () {
        const provider = yield* local
        const box = yield* provider.create({ id: 'changing' })
        yield* box.writeFile(path, recording)
        let seen = 0
        const read = Stream.runForEach(
          box.readTaskFile(path, recording.length),
          (part) =>
            Effect.sync(() => {
              seen += part.length
              if (seen !== chunk) return
              const file = join(box.workspace, path)
              if (change === 'grow') appendFileSync(file, Uint8Array.of(1))
              else truncateSync(file, chunk + 3)
            }),
        )
        const error = yield* Effect.flip(read)
        assert.strictEqual(
          error.reason,
          change === 'grow' ? 'too_large' : 'short_read',
        )
        assert.isAtMost(seen, recording.length)
      }),
  )
}
