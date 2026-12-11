import { assert, expectTypeOf, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import {
  type CommandAnswer,
  fakeSandboxProvider,
} from '../../src/sandbox/fake.ts'

const bytes = (text: string) => new TextEncoder().encode(text)

it.effect(
  'records exactly the command and environment given and exits with zero by default',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const box = yield* provider.create({ id: 'run' })
      const env = { PATH: '/bin' }
      const process = yield* box.spawn(['make', 'test'], { env })
      env.PATH = 'changed'
      assert.deepStrictEqual(yield* process.end, { kind: 'exited', code: 0 })
      yield* box.spawn(['ls'], { env: {}, cwd: box.temp })
      assert.deepStrictEqual(provider.record[0]?.commands, [
        {
          command: ['make', 'test'],
          env: { PATH: '/bin' },
          cwd: box.workspace,
          input: [],
        },
        { command: ['ls'], env: {}, cwd: box.temp, input: [] },
      ])
      const error = yield* Effect.flip(
        box.spawn(['ls'], { env: {}, cwd: '/etc' }),
      )
      assert.strictEqual(error._tag, 'SandboxFileError')
      assert.strictEqual(error.reason, 'outside')
    }),
)

it.effect('records input for a default command until its end is observed', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const box = yield* provider.create({ id: 'run' })
    const process = yield* box.spawn(['check'], { env: {} })
    yield* Stream.run(Stream.make(bytes('one'), bytes('two')), process.stdin)
    assert.deepStrictEqual(yield* process.end, { kind: 'exited', code: 0 })
    assert.deepStrictEqual(provider.record[0]?.commands[0]?.input, [
      bytes('one'),
      bytes('two'),
    ])
    const other = yield* box.spawn(['other'], { env: {} })
    yield* other.end
    const error = yield* Effect.flip(
      Stream.run(Stream.make(bytes('late')), other.stdin),
    )
    assert.strictEqual(error.reason, 'ended')
  }),
)

it.effect(
  'sends bytes to stdin and keeps each read even across a split character',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: ({ command, env }) => ({
          stdout: [Uint8Array.of(0xe2, 0x82), Uint8Array.of(0xac), 'ok'],
          stderr: `${command[0]}: ${env.MESSAGE}`,
          takes: '1 minute',
        }),
      })
      const box = yield* provider.create({ id: 'run' })
      const process = yield* box.spawn(['check'], {
        env: { MESSAGE: 'warning' },
      })
      yield* Stream.run(Stream.make(bytes('one'), bytes('two')), process.stdin)
      assert.deepStrictEqual(provider.record[0]?.commands[0]?.input, [
        bytes('one'),
        bytes('two'),
      ])
      const closed = yield* Effect.flip(
        Stream.run(Stream.make(bytes('three')), process.stdin),
      )
      assert.strictEqual(closed._tag, 'SandboxError')
      assert.strictEqual(closed.reason, 'ended')
      assert.deepStrictEqual(
        yield* Stream.runCollect(Stream.chunks(process.stdout)),
        [[Uint8Array.of(0xe2, 0x82)], [Uint8Array.of(0xac)], [bytes('ok')]],
      )
      assert.deepStrictEqual(yield* Stream.runCollect(process.stderr), [
        bytes('check: warning'),
      ])
    }),
)

it.effect(
  'distinguishes a command that exits with 127 from a missing command and a signal',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: ({ command }) => {
          switch (command[0]) {
            case 'missing':
              return { end: { kind: 'not_started', detail: 'ENOENT' } }
            case 'stop':
              return { end: { kind: 'signaled', signal: 'SIGTERM' } }
            default:
              return { end: { kind: 'exited', code: 127 } }
          }
        },
      })
      const box = yield* provider.create({ id: 'run' })
      const run = Effect.fnUntraced(function* (name: string) {
        const process = yield* box.spawn([name], { env: {} })
        return yield* process.end
      })
      assert.deepStrictEqual(yield* run('fail'), { kind: 'exited', code: 127 })
      assert.deepStrictEqual(yield* run('missing'), {
        kind: 'not_started',
        detail: 'ENOENT',
      })
      assert.deepStrictEqual(yield* run('stop'), {
        kind: 'signaled',
        signal: 'SIGTERM',
      })
    }),
)

it.effect(
  'waits on the clock that made the fake, even when spawned on another clock',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: () => ({ takes: '1 minute' }),
      })
      const box = yield* provider.create({ id: 'run' })
      const process = yield* TestClock.withLive(
        box.spawn(['slow'], { env: {} }),
      )
      const end = yield* Effect.forkChild(process.end)
      yield* TestClock.adjust('59 seconds')
      assert.isUndefined(end.pollUnsafe())
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(yield* Fiber.join(end), {
        kind: 'exited',
        code: 0,
      })
    }),
)

it.effect(
  'ends a running process when either its scope or the sandbox ends',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: () => ({ takes: '1 hour' }),
      })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* provider
        .create({ id: 'run' })
        .pipe(Scope.provide(scope))
      const first = yield* Effect.scoped(box.spawn(['first'], { env: {} }))
      assert.deepStrictEqual(yield* first.end, {
        kind: 'signaled',
        signal: 'SIGKILL',
      })
      const second = yield* box.spawn(['second'], { env: {} })
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* second.end, {
        kind: 'signaled',
        signal: 'SIGKILL',
      })
      const error = yield* Effect.flip(box.spawn(['third'], { env: {} }))
      assert.strictEqual(error._tag, 'SandboxError')
      assert.strictEqual(error.reason, 'ended')
    }),
)

it.effect(
  'refuses input during sandbox shutdown with a separate process scope',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: () => ({ takes: '1 hour' }),
      })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* provider
        .create({ id: 'run' })
        .pipe(Scope.provide(scope))
      // Pause shutdown between stopping the command and releasing the sandbox.
      const stopping = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      yield* Scope.addFinalizer(
        scope,
        Effect.andThen(
          Deferred.succeed(stopping, undefined),
          Deferred.await(resume),
        ),
      )
      const process = yield* box.spawn(['slow'], { env: {} })
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* Deferred.await(stopping)
      const write = yield* Effect.exit(
        Stream.run(Stream.make(bytes('late')), process.stdin),
      )
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(closing)
      assert.deepStrictEqual(provider.record[0]?.commands[0]?.input, [])
      const error = yield* Effect.flip(write)
      assert.strictEqual(error._tag, 'SandboxError')
      assert.strictEqual(error.reason, 'ended')
    }),
)

it('a script cannot put both a link and JSON at the result path', () => {
  expectTypeOf<{ result: false; link: string }>().not.toExtend<CommandAnswer>()
})

it.effect(
  'writes the result as JSON before the end, even without a reader waiting',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: () => ({ takes: '1 minute', result: { ok: true } }),
      })
      const box = yield* provider.create({ id: 'run' })
      const path = `${box.temp}/out/result.json`
      const env = { NIGEL_RESULT_FILE: path }
      const process = yield* box.spawn(['check'], { env })
      yield* TestClock.adjust('59 seconds')
      assert.isFalse(yield* box.exists(path))
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(
        yield* box.readFile(path, 100),
        bytes('{"ok":true}'),
      )
      assert.deepStrictEqual(yield* process.end, { kind: 'exited', code: 0 })
    }),
)

it.effect('writes a relative result in the working folder of the command', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({
      name: 'fake',
      answer: () => ({ result: true }),
    })
    const box = yield* provider.create({ id: 'run' })
    const process = yield* box.spawn(['check'], {
      cwd: box.temp,
      env: { NIGEL_RESULT_FILE: 'out/result' },
    })
    yield* process.end
    assert.deepStrictEqual(
      yield* box.readFile(`${box.temp}/out/result`, 4),
      bytes('true'),
    )
    assert.isFalse(yield* box.exists('out/result'))
  }),
)

it.effect(
  'writes nothing without a path or result, or after interruption',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: ({ command }) => {
          if (command[0] === 'none') return {}
          if (command[0] === 'slow')
            return { result: 'late', takes: '1 minute' }
          return { result: false }
        },
      })
      const box = yield* provider.create({ id: 'run' })
      const env = { NIGEL_RESULT_FILE: 'result' }
      const noPath = yield* box.spawn(['check'], { env: {} })
      yield* noPath.end
      const noResult = yield* box.spawn(['none'], { env })
      yield* noResult.end
      yield* Effect.scoped(box.spawn(['slow'], { env }))
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(provider.record[0]?.files.size, 0)
      const withResult = yield* box.spawn(['check'], { env })
      yield* withResult.end
      assert.deepStrictEqual(yield* box.readFile('result', 5), bytes('false'))
    }),
)

it.effect(
  'records a link in place of a result and follows it neither at the leaf nor in a parent',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({
        name: 'fake',
        answer: () => ({ link: '/elsewhere' }),
      })
      const box = yield* provider.create({ id: 'run' })
      yield* box.writeFile('work/file', bytes('x'))
      const process = yield* box.spawn(['link'], {
        cwd: 'work',
        env: { NIGEL_RESULT_FILE: 'out/link' },
      })
      yield* process.end
      const link = 'work/out/link'
      assert.strictEqual(
        provider.record[0]?.links.get(`${box.workspace}/${link}`),
        '/elsewhere',
      )
      assert.isFalse(yield* box.exists('out/link'))
      assert.isTrue(yield* box.exists(link))
      assert.isFalse(yield* box.exists(`${link}/`))
      for (const path of [link, `${link}/file`, `${link}/../file`]) {
        const read = yield* Effect.flip(box.readFile(path, 10))
        const write = yield* Effect.flip(box.writeFile(path, bytes('x')))
        for (const error of [read, write]) {
          assert.strictEqual(error._tag, 'SandboxFileError')
          assert.strictEqual(error.reason, 'not_a_file')
        }
      }
      assert.isFalse(yield* box.exists('work/out/file'))
    }),
)
