import { assert, expectTypeOf, it } from '@effect/vitest'
import { Duration, Effect, Exit, Fiber, Scope } from 'effect'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import type { Sandbox, SandboxProvider } from '../../src/sandbox/types.ts'

it('requires a scope to create a sandbox or process and an explicit environment to spawn', () => {
  expectTypeOf<
    Effect.Services<ReturnType<SandboxProvider['create']>>
  >().toEqualTypeOf<Scope.Scope>()
  expectTypeOf<
    Effect.Services<ReturnType<Sandbox['spawn']>>
  >().toEqualTypeOf<Scope.Scope>()
  expectTypeOf<Parameters<Sandbox['spawn']>[1]>().toExtend<{
    env: Readonly<Record<string, string>>
  }>()
})

it.effect(
  'declares its name, eight capabilities and optional warm period',
  () =>
    Effect.gen(function* () {
      const provider: SandboxProvider = yield* fakeSandboxProvider({
        name: 'acme',
        warmPeriod: '2 hours',
      })
      assert.strictEqual(provider.name, 'acme')
      assert.deepStrictEqual(provider.capabilities, {
        suspend: false,
        snapshot: false,
        sharedSnapshots: false,
        fork: false,
        persistent: false,
        boundary: false,
        egressHosts: false,
        egressProxy: false,
      })
      assert.deepStrictEqual(provider.warmPeriod, Duration.hours(2))
      const plain = yield* fakeSandboxProvider({ name: 'fake' })
      assert.isUndefined(plain.warmPeriod)
    }),
)

it.effect(
  'records the id and image and gives four separate empty folders',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const box = yield* provider.create({ id: 'Run_7-1', image: 'node:24' })
      const folders = [box.workspace, box.home, box.config, box.temp]
      assert.strictEqual(new Set(folders).size, 4)
      for (const folder of folders) {
        assert.include(folder, '/Run_7-1/')
        assert.isFalse(folder.startsWith(`${box.workspace}/`))
        assert.isTrue(yield* box.exists(folder))
      }
      assert.strictEqual(provider.record[0]?.files.size, 0)
      assert.strictEqual(provider.record[0]?.links.size, 0)
      yield* provider.create({ id: 'two' })
      assert.deepStrictEqual(
        provider.record.map(({ id, image }) => [id, image]),
        [
          ['Run_7-1', 'node:24'],
          ['two', undefined],
        ],
      )
    }),
)

it.effect('refuses an invalid or occupied id without creating a sandbox', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    yield* provider.create({ id: 'run' })
    for (const id of ['', 'a/b', '../a', 'a b', 'ä', 'run']) {
      const error = yield* Effect.flip(provider.create({ id }))
      assert.strictEqual(error._tag, 'SandboxError')
      assert.strictEqual(error.reason, 'not_created', id)
    }
    assert.strictEqual(provider.record.length, 1)
  }),
)

it.effect(
  'reports destroyed only after the scope ends and refuses further work',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* provider
        .create({ id: 'run' })
        .pipe(Scope.provide(scope))
      const waiting = yield* Effect.forkChild(box.ended, {
        startImmediately: true,
      })
      assert.isUndefined(waiting.pollUnsafe())
      assert.isFalse(provider.record[0]?.ended)
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual((yield* Fiber.join(waiting)).reason, 'destroyed')
      assert.isTrue(provider.record[0]?.ended)
      const error = yield* Effect.flip(box.readFile('file', 10))
      assert.strictEqual(error._tag, 'SandboxError')
      assert.strictEqual(error.reason, 'ended')
    }),
)

const bytes = (text: string) => new TextEncoder().encode(text)

it.effect(
  'creates parent folders, copies bytes and accepts the exact byte limit',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const box = yield* provider.create({ id: 'one' })
      const files = provider.record[0]?.files
      const data = bytes('€')
      yield* box.writeFile('src/nested/file', data)
      data.fill(0)
      assert.isTrue(yield* box.exists('src/nested'))
      assert.isTrue(yield* box.exists('src/nested/'))
      assert.isFalse(yield* box.exists('src/nested/file/'))
      const absolute = `${box.workspace}/src/nested/file`
      const read = yield* box.readFile(absolute, 3)
      assert.deepStrictEqual(read, bytes('€'))
      read.fill(0)
      assert.strictEqual(files?.size, 1)
      assert.deepStrictEqual(files?.get(absolute), bytes('€'))
      assert.deepStrictEqual(Array.from(files ?? []), [[absolute, bytes('€')]])
      for (const folder of [box.home, box.config, box.temp]) {
        yield* box.writeFile(`${folder}/file`, bytes('ok'))
        assert.deepStrictEqual(
          yield* box.readFile(`${folder}/file`, 2),
          bytes('ok'),
        )
      }
      const other = yield* provider.create({ id: 'two' })
      assert.isFalse(yield* other.exists('src'))
    }),
)

it.effect('only steps back through an existing folder', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const box = yield* provider.create({ id: 'run' })
    yield* box.writeFile('file', bytes('original'))
    const path = 'missing/../file'
    assert.isFalse(yield* box.exists(path))
    for (const operation of [
      box.readFile(path, 10),
      box.writeFile(path, bytes('changed')),
      box.spawn(['check'], { env: {}, cwd: 'missing/..' }),
    ]) {
      const error = yield* Effect.flip(Effect.asVoid(operation))
      assert.strictEqual(error._tag, 'SandboxFileError')
      assert.strictEqual(error.reason, 'not_found')
    }
    assert.isFalse(yield* box.exists('missing'))
    yield* box.writeFile('missing/child', bytes('child'))
    assert.isTrue(yield* box.exists(path))
    assert.deepStrictEqual(yield* box.readFile(path, 10), bytes('original'))
  }),
)

it.effect('refuses missing, non-regular, oversized and outside files', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const box = yield* provider.create({ id: 'run' })
    yield* box.writeFile('src/file', bytes('€'))
    const cases = [
      ['not_found', box.readFile('missing', 10)],
      ['not_a_file', box.readFile('src', 10)],
      ['not_a_file', box.readFile('src/file/', 10)],
      ['not_a_file', box.writeFile('new/', bytes('x'))],
      ['not_a_file', box.writeFile('new/.', bytes('x'))],
      ['not_a_file', box.writeFile('new/child/..', bytes('x'))],
      ['not_a_file', box.writeFile('src', bytes('x'))],
      ['not_a_file', box.writeFile('src/file/x', bytes('x'))],
      ['too_large', box.readFile('src/file', 2)],
      ['outside', box.exists('/etc')],
      ['outside', box.readFile(`${box.workspace}-other/file`, 10)],
      ['outside', box.writeFile('src/../../x', bytes('x'))],
      ['outside', box.writeFile('../home/file', bytes('x'))],
    ] as const
    for (const [reason, operation] of cases) {
      const error = yield* Effect.flip(Effect.asVoid(operation))
      assert.strictEqual(error._tag, 'SandboxFileError')
      assert.strictEqual(error.reason, reason)
    }
  }),
)
