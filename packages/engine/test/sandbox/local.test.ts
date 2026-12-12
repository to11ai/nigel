import {
  chmodSync,
  existsSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Duration, Effect, Exit, Scope, Stream } from 'effect'
import { vi } from 'vitest'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(realpathSync(tmpdir()), 'nigel-'))),
  (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
)

it.live(
  'offers empty sibling folders for one lifetime on Linux and macOS only',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const unsupported = yield* Effect.flip(
        localSandboxProvider({ root, platform: 'win32' }),
      )
      assert.strictEqual(unsupported.reason, 'not_supported')
      assert.match(unsupported.message, /Windows/)
      for (const platform of ['linux', 'darwin'] as const) {
        const provider = yield* localSandboxProvider({ root, platform })
        assert.strictEqual(provider.name, 'local')
        assert.deepStrictEqual(provider.warmPeriod, Duration.hours(2))
        assert.isTrue(
          Object.values(provider.capabilities).every(
            (value) => value === false,
          ),
        )
        const id = 'Run_7-1'
        const box = yield* Effect.scoped(
          Effect.gen(function* () {
            const sandbox = yield* provider.create({ id })
            const dirs = [
              sandbox.workspace,
              sandbox.home,
              sandbox.temp,
              sandbox.config,
            ]
            assert.strictEqual(new Set(dirs).size, 4)
            for (const dir of dirs) {
              assert.strictEqual(dirname(dir), join(root, id))
              assert.deepStrictEqual(readdirSync(dir), [])
            }
            for (const bad of ['', '../escape', 'a.b', id])
              assert.strictEqual(
                (yield* Effect.flip(provider.create({ id: bad }))).reason,
                'not_created',
              )
            return sandbox
          }),
        )
        assert.strictEqual((yield* box.ended).reason, 'destroyed')
        assert.isFalse(existsSync(join(root, id)))
      }
    }),
)

it.live('holds the id even if a command removed its folder', () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const provider = yield* localSandboxProvider({ root })
    yield* provider.create({ id: 'held' })
    rmSync(join(root, 'held'), { recursive: true })
    assert.strictEqual(
      (yield* Effect.flip(provider.create({ id: 'held' }))).reason,
      'not_created',
    )
  }),
)

it.live('removes a folder a command left unreadable', () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const provider = yield* localSandboxProvider({ root })
    yield* Effect.scoped(
      Effect.gen(function* () {
        const box = yield* provider.create({ id: 'locked' })
        yield* box.writeFile('sub/file', Uint8Array.of(1))
        chmodSync(join(box.workspace, 'sub'), 0)
      }),
    )
    assert.isFalse(existsSync(join(root, 'locked')))
  }),
)

it.live('distinguishes an operating system error from a non-regular file', () =>
  Effect.gen(function* () {
    const provider = yield* localSandboxProvider({ root: yield* temporary })
    const box = yield* provider.create({ id: 'io' })
    const failure = yield* Effect.flip(
      box.writeFile('x'.repeat(5000), Uint8Array.of(1)),
    )
    assert.strictEqual(failure._tag, 'SandboxError')
    assert.isDefined(failure.cause)
  }),
)

it.live(
  'only reads and writes small regular files inside a single folder tree',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const provider = yield* localSandboxProvider({ root })
      const box = yield* provider.create({ id: 'files' })
      const bytes = Uint8Array.of(0, 255, 18)
      for (const path of [
        'a/b/file',
        `${box.config}/settings`,
        `${box.temp}/result`,
        `${box.home}/file`,
      ]) {
        yield* box.writeFile(path, bytes)
        assert.isTrue(yield* box.exists(path))
        assert.deepStrictEqual(yield* box.readFile(path, 3), bytes)
        assert.strictEqual(
          (yield* Effect.flip(box.readFile(path, 2))).reason,
          'too_large',
        )
      }
      symlinkSync('a/b/file', join(box.workspace, 'link'))
      symlinkSync('a', join(box.workspace, 'folder'))
      assert.isTrue(yield* box.exists('link'))
      assert.isFalse(yield* box.exists('folder/'))
      assert.isFalse(yield* box.exists('missing/../link'))
      assert.isTrue(yield* box.exists('a/../link'))
      assert.strictEqual(
        (yield* Effect.flip(box.readFile('absent', 0))).reason,
        'not_found',
      )
      for (const [path, reason] of [
        ['link', 'not_a_file'],
        ['folder/b/file', 'not_a_file'],
        ['folder/../x', 'not_a_file'],
        ['a', 'not_a_file'],
        ['a/b/file/', 'not_a_file'],
        ['../home/file', 'outside'],
        [root, 'outside'],
        ['missing/../file', 'not_found'],
      ] as const) {
        assert.strictEqual(
          (yield* Effect.flip(box.readFile(path, 3))).reason,
          reason,
          path,
        )
        assert.strictEqual(
          (yield* Effect.flip(box.writeFile(path, new Uint8Array()))).reason,
          reason,
          path,
        )
      }
      assert.deepStrictEqual(yield* box.readFile('a/b/file', 3), bytes)
    }),
)

it.live(
  'runs in the chosen folder with only the given environment and pipes bytes both ways',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const provider = yield* localSandboxProvider({ root })
      const box = yield* provider.create({ id: 'command' })
      const env = { ONLY: 'a=b c' }
      process.env.NIGEL_PLANTED = 'private'
      try {
        const child = yield* box.spawn(['/usr/bin/env'], { env })
        assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 0 })
        assert.strictEqual(
          Buffer.concat(yield* Stream.runCollect(child.stdout)).toString(),
          'ONLY=a=b c\n',
        )
      } finally {
        delete process.env.NIGEL_PLANTED
      }
      for (const cwd of [undefined, box.temp]) {
        const child = yield* box.spawn(
          ['/bin/sh', '-c', 'pwd >&2; /bin/cat; exit 127'],
          { env: {}, cwd },
        )
        const bytes = Buffer.from([255, 0, 1])
        yield* Stream.run(Stream.make(bytes), child.stdin)
        assert.deepStrictEqual(
          Buffer.concat(yield* Stream.runCollect(child.stdout)),
          bytes,
        )
        assert.strictEqual(
          Buffer.concat(yield* Stream.runCollect(child.stderr)).toString(),
          `${cwd ?? box.workspace}\n`,
        )
        assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 127 })
      }
      assert.strictEqual(
        (yield* Effect.flip(box.spawn(['/bin/pwd'], { env, cwd: root })))
          .reason,
        'outside',
      )
      const missing = yield* box.spawn(['./absent'], { env })
      assert.strictEqual((yield* missing.end).kind, 'not_started')
      const killed = yield* box.spawn(['/bin/sh', '-c', 'kill -TERM $$'], {
        env,
      })
      assert.deepStrictEqual(yield* killed.end, {
        kind: 'signaled',
        signal: 'SIGTERM',
      })
    }),
)

it.live(
  'ends the whole process group even when a child ignores SIGTERM',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
        killDelayMs: 50,
      })
      const box = yield* provider.create({ id: 'group' })
      const child = yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* box.spawn(
            [
              '/bin/sh',
              '-c',
              `trap '' TERM; /bin/sleep 4 & echo ready >&2; wait`,
            ],
            { env: {} },
          )
          yield* Stream.runHead(command.stderr)
          return command
        }),
      )
      assert.deepStrictEqual(yield* child.end, {
        kind: 'signaled',
        signal: 'SIGKILL',
      })
      // The sleep holds its copy of stdout open until it too is gone.
      yield* Stream.runDrain(child.stdout).pipe(Effect.timeout('1 second'))
    }),
  { timeout: 3000 },
)

it.live('forgets a group when the last child leaves after the leader', () =>
  Effect.gen(function* () {
    const provider = yield* localSandboxProvider({
      root: yield* temporary,
      killDelayMs: 50,
    })
    const box = yield* provider.create({ id: 'reuse' })
    const scope = yield* Scope.fork(yield* Effect.scope)
    const child = yield* Effect.provideService(
      box.spawn(['/bin/sh', '-c', 'echo $$ >&2; /bin/sleep 0.3 & exit 0'], {
        env: {},
      }),
      Scope.Scope,
      scope,
    )
    const pid = Number(
      Buffer.concat(yield* Stream.runCollect(child.stderr)).toString(),
    )
    assert.isAbove(pid, 1)
    assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 0 })
    yield* Stream.runDrain(child.stdout)
    // Simulate reuse only after the real child has exited. Never send a
    // destructive signal to a number whose owner the test no longer knows.
    const kill = process.kill.bind(process)
    const signals: unknown[] = []
    const spy = vi
      .spyOn(process, 'kill')
      .mockImplementation((target, signal) => {
        if (target === pid && signal === 0) return true
        if (target !== -pid) return kill(target, signal)
        if (signal !== 0) signals.push(signal)
        return true
      })
    try {
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(signals, [])
    } finally {
      spy.mockRestore()
    }
  }),
)

it.live(
  'closing the sandbox stops a process in another scope and retires old handles',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
      })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* Effect.provideService(
        provider.create({ id: 'again' }),
        Scope.Scope,
        scope,
      )
      const child = yield* box.spawn(['/bin/sleep', '3'], { env: {} })
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* child.end, {
        kind: 'signaled',
        signal: 'SIGTERM',
      })
      const next = yield* provider.create({ id: 'again' })
      assert.strictEqual(
        (yield* Effect.flip(box.writeFile('old', Uint8Array.of(1)))).reason,
        'ended',
      )
      assert.strictEqual(
        (yield* Effect.flip(box.spawn(['/bin/pwd'], { env: {} }))).reason,
        'ended',
      )
      assert.isFalse(yield* next.exists('old'))
    }),
  { timeout: 3000 },
)
