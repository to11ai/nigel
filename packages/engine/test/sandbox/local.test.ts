import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import fs, { mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getDefaultHighWaterMark } from 'node:stream'
import { assert, it } from '@effect/vitest'
import { Duration, Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { vi } from 'vitest'
import {
  inspectLocalWork,
  localSandboxProvider,
} from '../../src/sandbox/local.ts'
import { directorySignal } from '../helpers/directory.ts'

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(realpathSync(tmpdir()), 'nigel-'))),
  (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
)

function registrations(folder: string) {
  return readdirSync(folder).filter((name) => name.startsWith('.nigel-work-'))
}

const firstLine = <E>(pipe: Stream.Stream<Uint8Array, E>) =>
  pipe.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.take(1),
    Stream.mkString,
  )

it.live(
  'a command can see its own guard registration from its first instruction',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const provider = yield* localSandboxProvider({ root })
      const box = yield* provider.create({ id: 'registered' })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* box.spawn(
            [
              '/bin/sh',
              '-c',
              'cat ../.nigel-work-* > record && echo "$PPID" > owner',
            ],
            { env: { PATH: '/bin:/usr/bin' } },
          )
          assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 0 })
          const record = JSON.parse(
            readFileSync(join(box.workspace, 'record'), 'utf8'),
          )
          assert.deepStrictEqual(record, {
            sandbox: 'registered',
            guard: Number(readFileSync(join(box.workspace, 'owner'), 'utf8')),
            launch: record.launch,
          })
          assert.match(record.launch, /^[a-f0-9-]{36}$/)
          const folder = dirname(box.workspace)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const second = yield* box.spawn(['/bin/true'], { env: {} })
              assert.deepStrictEqual(yield* second.end, {
                kind: 'exited',
                code: 0,
              })
              assert.lengthOf(registrations(folder), 2)
            }),
          )
          assert.deepStrictEqual(registrations(folder), [
            `.nigel-work-${record.launch}`,
          ])
        }),
      )
      assert.isEmpty(registrations(dirname(box.workspace)))
    }),
)

it.live('cleans up after a command removes its launch record', () =>
  Effect.gen(function* () {
    const provider = yield* localSandboxProvider({ root: yield* temporary })
    const box = yield* Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* provider.create({ id: 'missing' })
        const child = yield* sandbox.spawn(
          ['/bin/sh', '-c', '/bin/rm ../.nigel-work-*'],
          { env: {} },
        )
        assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 0 })
        return sandbox
      }),
    )
    assert.strictEqual((yield* box.ended).reason, 'destroyed')
    assert.isFalse(existsSync(dirname(box.workspace)))
  }),
)

for (const fault of ['shutdown', 'disk failure']) {
  it.live(`a ${fault} during registration prevents dispatch`, () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const scope = yield* Scope.fork(yield* Effect.scope)
      const provider = yield* localSandboxProvider({ root })
      const box = yield* provider
        .create({ id: 'race' })
        .pipe(Scope.provide(scope))
      const started = join(root, 'started')
      const pending = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const { open } = fs
      const spy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (path, ...args) => {
          if (path === root) {
            pending.resolve()
            await release.promise
            if (fault === 'disk failure') throw new Error('disk failure')
          }
          return open(path, ...args)
        })
      syncBuiltinESMExports()
      try {
        const spawning = yield* Effect.forkChild(
          box.spawn(['/bin/sh', '-c', 'echo started > "$STARTED"'], {
            env: { STARTED: started },
          }),
        )
        yield* Effect.promise(() => pending.promise)
        const closing =
          fault === 'shutdown'
            ? yield* Effect.forkChild(Scope.close(scope, Exit.void), {
                startImmediately: true,
              })
            : undefined
        release.resolve()
        const child = yield* Fiber.join(spawning)
        if (closing) yield* Fiber.join(closing)
        assert.strictEqual((yield* child.end).kind, 'not_started')
        assert.isFalse(existsSync(started))
      } finally {
        release.resolve()
        spy.mockRestore()
        syncBuiltinESMExports()
      }
    }),
  )
}

it.live('missing or inconsistent registrations leave recovery unresolved', () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const inspect = inspectLocalWork(root, 'possible')
    assert.strictEqual((yield* inspect).groups, 'unknown')
    const provider = yield* localSandboxProvider({ root })
    const box = yield* provider.create({ id: 'possible' })
    const folder = dirname(box.workspace)
    assert.strictEqual((yield* inspect).groups, 'unknown')
    const launch = crypto.randomUUID()
    const file = join(folder, `.nigel-work-${launch}`)
    const record = { sandbox: 'possible', guard: 12345, launch }
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      for (const text of [
        '{',
        JSON.stringify({ ...record, guard: 1 }),
        JSON.stringify({ ...record, guard: 2 ** 32 }),
        JSON.stringify({ ...record, sandbox: 'other' }),
        JSON.stringify({ ...record, launch: crypto.randomUUID() }),
      ]) {
        writeFileSync(file, text)
        assert.strictEqual((yield* inspect).groups, 'unknown')
        assert.strictEqual(readFileSync(file, 'utf8'), text)
      }
      rmSync(file)
      const other = join(root, 'other')
      writeFileSync(other, JSON.stringify(record))
      symlinkSync(other, file)
      assert.strictEqual((yield* inspect).groups, 'unknown')
      assert.isEmpty(spy.mock.calls)
    } finally {
      spy.mockRestore()
    }
  }),
)

it.live(
  'a reused group number prevents absence but never receives a signal',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const provider = yield* localSandboxProvider({ root })
      const box = yield* provider.create({ id: 'reuse' })
      for (const guard of [321, 456]) {
        const launch = crypto.randomUUID()
        writeFileSync(
          join(dirname(box.workspace), `.nigel-work-${launch}`),
          JSON.stringify({ sandbox: 'reuse', guard, launch }),
        )
      }
      const spy = vi.spyOn(process, 'kill').mockImplementation((target) => {
        if (target === -456) return true
        throw Object.assign(new Error('Gone'), { code: 'ESRCH' })
      })
      try {
        assert.strictEqual(
          (yield* inspectLocalWork(root, 'reuse')).groups,
          'occupied',
        )
        assert.sameDeepMembers(spy.mock.calls, [
          [-321, 0],
          [-456, 0],
        ])
      } finally {
        spy.mockRestore()
      }
    }),
)

function crash(root: string, phase: string) {
  const runner =
    /* external deadline: runner fails to reach its crash point */ spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'crashing-runner.ts'), phase],
      { cwd: root, env: {}, encoding: 'utf8', timeout: 3000 },
    )
  assert.strictEqual(runner.signal, 'SIGKILL', runner.stderr)
}

const gone = (pid: number) =>
  Effect.promise(() =>
    /* external poll: orphan processes and groups have no child exit event */ vi.waitFor(
      () => assert.throws(() => process.kill(pid, 0), /ESRCH/),
      { timeout: 1000, interval: 10 },
    ),
  )

for (const [phase, groups] of [
  ['managed', 'occupied'],
  ['detached', 'absent'],
] as const) {
  it.live(
    `guard loss with a ${phase} survivor reports ${groups} and limited coverage`,
    () =>
      Effect.gen(function* () {
        const root = yield* temporary
        const folder = join(root, 'abandoned')
        crash(root, phase)
        const workspace = join(folder, 'workspace')
        const published = join(workspace, 'survivor')
        let survivor: number | undefined
        try {
          yield* Effect.promise(() =>
            directorySignal(workspace, () => existsSync(published), 1000),
          )
          const pid = Number(readFileSync(published, 'utf8'))
          assert.isAbove(pid, 1)
          survivor = pid
          const file = join(folder, String(registrations(folder)[0]))
          const evidence = readFileSync(file, 'utf8')
          const { guard } = JSON.parse(evidence)
          if (phase === 'detached') yield* gone(-guard)
          assert.throws(() => process.kill(guard, 0), /ESRCH/)
          assert.deepStrictEqual(yield* inspectLocalWork(root, 'abandoned'), {
            groups,
            coverage: 'group_only',
          })
          const provider = yield* localSandboxProvider({ root })
          assert.strictEqual(provider.recoveryCoverage, 'group_only')
          assert.isTrue(process.kill(survivor, 0))
          assert.strictEqual(readFileSync(file, 'utf8'), evidence)
        } finally {
          writeFileSync(join(workspace, 'release'), '')
          const released = () => existsSync(join(workspace, 'released'))
          if (survivor !== undefined) {
            yield* gone(survivor)
            assert.isTrue(released())
          } else {
            yield* Effect.promise(() =>
              directorySignal(workspace, released, 1000),
            )
          }
        }
      }),
  )
}

for (const phase of ['registering', 'running']) {
  it.live(
    `runner death while ${phase} preserves ownership and stops the group`,
    () =>
      Effect.gen(function* () {
        const root = yield* temporary
        const folder = join(root, 'abandoned')
        writeFileSync(join(root, 'other'), 'keep')
        crash(root, phase)
        const records = registrations(folder)
        assert.lengthOf(records, 1)
        const file = join(folder, String(records[0]))
        const evidence = readFileSync(file, 'utf8')
        const { guard } = JSON.parse(evidence)
        yield* localSandboxProvider({ root })
        assert.strictEqual(readFileSync(file, 'utf8'), evidence)
        assert.strictEqual(readFileSync(join(root, 'other'), 'utf8'), 'keep')
        yield* gone(guard)
        const owner = join(folder, 'workspace/guard')
        if (phase === 'registering') {
          assert.isFalse(existsSync(owner))
          return
        }
        assert.strictEqual(Number(readFileSync(owner, 'utf8')), guard)
        const pids = readFileSync(
          join(root, 'abandoned/workspace/pids'),
          'utf8',
        )
          .trim()
          .split(' ')
          .map(Number)
        assert.strictEqual(new Set(pids).size, 3)
        yield* Effect.promise(() =>
          /* external poll: orphan descendants have no child exit events */ vi.waitFor(
            () => {
              for (const pid of pids)
                assert.throws(() => process.kill(pid, 0), /ESRCH/)
            },
            { timeout: 2000, interval: 10 },
          ),
        )
      }),
  )
}

it.live(
  'on startup removes only marked sandbox folders without following links',
  () =>
    Effect.gen(function* () {
      const outside = yield* temporary
      const provider = yield* localSandboxProvider({ root: outside })
      const box = yield* provider.create({ id: 'original' })
      const folder = dirname(box.workspace)
      const mark = '.nigel-sandbox'
      const root = yield* temporary
      for (const id of ['one', 'two'])
        cpSync(folder, join(root, id), { recursive: true })
      mkdirSync(join(root, 'keep'))
      writeFileSync(join(root, 'file'), 'keep')
      symlinkSync(folder, join(root, 'link'))
      mkdirSync(join(root, 'other'))
      symlinkSync(join(folder, mark), join(root, 'other', mark))
      yield* localSandboxProvider({ root })
      assert.deepStrictEqual(readdirSync(root).sort(), [
        'file',
        'keep',
        'link',
        'other',
      ])
      assert.strictEqual(readFileSync(join(root, 'file'), 'utf8'), 'keep')
      assert.isTrue(existsSync(join(folder, mark)))
    }),
)

it.live('refuses a shared root and ignores marks in shared folders', () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const folder = join(root, 'project')
    mkdirSync(folder, { mode: 0o700 })
    const mark = join(folder, '.nigel-sandbox')
    writeFileSync(mark, '')
    chmodSync(root, 0o770)
    const error = yield* Effect.flip(localSandboxProvider({ root }))
    assert.strictEqual(error.reason, 'not_created')
    assert.isTrue(existsSync(mark))
    chmodSync(root, 0o755)
    chmodSync(folder, 0o777)
    yield* localSandboxProvider({ root })
    assert.isTrue(existsSync(mark))
  }),
)

it.live(
  'an inaccessible folder does not block cleanup of other sandboxes',
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const locked = join(root, 'locked')
      const abandoned = join(root, 'abandoned')
      mkdirSync(locked)
      mkdirSync(abandoned, { mode: 0o700 })
      writeFileSync(join(abandoned, '.nigel-sandbox'), '')
      yield* Effect.acquireRelease(
        Effect.sync(() => chmodSync(locked, 0)),
        () => Effect.sync(() => chmodSync(locked, 0o700)),
      )
      yield* localSandboxProvider({ root })
      assert.isFalse(existsSync(abandoned))
      assert.strictEqual(
        (yield* Effect.promise(() => fs.lstat(locked))).mode & 0o777,
        0,
      )
    }),
)

for (const scenario of ['request', 'stop', 'incomplete', 'exhausted']) {
  it.live(`the runner closes a guard with broken pipes: ${scenario}`, () =>
    Effect.gen(function* () {
      const args = [
        process.execPath,
        join(import.meta.dirname, 'closed-control.ts'),
        scenario,
      ]
      const runner =
        /* external deadline: guard fails to close broken pipes */ spawnSync(
          '/bin/sh',
          ['-c', 'ulimit -n 48 && exec "$@"', 'runner', ...args],
          {
            cwd: yield* temporary,
            env: {},
            encoding: 'utf8',
            timeout: 3000,
          },
        )
      assert.strictEqual(runner.status, 0, runner.stderr)
    }),
  )
}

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

it.live(
  'a catalogue write refuses a hard link without changing the other file',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({ root: yield* temporary })
      const box = yield* provider.create({ id: 'catalogue' })
      const original = join(box.workspace, 'notes')
      const catalogue = join(box.temp, 'file-catalogue.json')
      writeFileSync(original, 'keep')
      linkSync(original, catalogue)
      const error = yield* Effect.flip(
        box.writeFile(catalogue, Buffer.from('[]')),
      )
      assert.strictEqual(readFileSync(original, 'utf8'), 'keep')
      assert.strictEqual(error.reason, 'not_a_file')
    }),
)

it.live('rechecks a parent created between lookup and mkdir', () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const provider = yield* localSandboxProvider({ root })
    const box = yield* provider.create({ id: 'race' })
    const { mkdir } = fs
    const race = vi
      .spyOn(fs, 'mkdir')
      .mockImplementationOnce(async (path) => {
        await mkdir(path)
        await mkdir(path)
      })
      .mockImplementationOnce(async (path) => {
        symlinkSync(root, path)
        await mkdir(path)
      })
    syncBuiltinESMExports()
    try {
      const bytes = Uint8Array.of(42)
      yield* box.writeFile('folder/result', bytes)
      assert.deepStrictEqual(yield* box.readFile('folder/result', 1), bytes)
      const error = yield* Effect.flip(box.writeFile('link/result', bytes))
      assert.strictEqual(error.reason, 'not_a_file')
      assert.isFalse(existsSync(join(root, 'result')))
    } finally {
      race.mockRestore()
      syncBuiltinESMExports()
    }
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

it.live('ends the whole process group even when a child ignores SIGTERM', () =>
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
        assert.strictEqual(yield* firstLine(command.stderr), 'ready')
        return command
      }),
    )
    assert.deepStrictEqual(yield* child.end, {
      kind: 'signaled',
      signal: 'SIGKILL',
    })
    yield* Stream.runDrain(child.stdout).pipe(
      /* external deadline: surviving child holds stdout open */ Effect.timeout(
        '1 second',
      ),
    )
  }),
)

it.live(
  'never signals a saved group even when its replacement has no leader',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
        killDelayMs: 50,
      })
      const box = yield* provider.create({ id: 'reuse' })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const child = yield* Effect.provideService(
        box.spawn(['/bin/sh', '-c', 'echo $$; read line; exit 0'], {
          env: {},
        }),
        Scope.Scope,
        scope,
      )
      assert.strictEqual((yield* Stream.runHead(child.stdout))._tag, 'Some')
      // Both the original group with a surviving child and a replacement
      // whose leader has exited answer the same two probes.
      let probes = 0
      const signals: unknown[] = []
      const spy = vi
        .spyOn(process, 'kill')
        .mockImplementation((target, signal) => {
          if (signal !== 0) {
            signals.push(signal)
            return true
          }
          if (target < 0 && ++probes <= 3) return true
          throw Object.assign(new Error('Gone'), { code: 'ESRCH' })
        })
      try {
        yield* Stream.run(Stream.make(Buffer.from('go\n')), child.stdin)
        assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 0 })
        yield* Scope.close(scope, Exit.void)
        assert.deepStrictEqual(signals, [])
      } finally {
        spy.mockRestore()
      }
    }),
)

it.live(
  'the guard remains the group leader after a command starts a service and exits',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
        killDelayMs: 75,
      })
      const box = yield* provider.create({ id: 'service' })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const child = yield* Effect.provideService(
        box.spawn(
          [
            '/bin/sh',
            '-c',
            `trap '' TERM; /bin/sleep 5 >/dev/null 2>&1 & echo "$PPID $!"; /bin/ps -o pgid= -p $$; exit 7`,
          ],
          { env: {} },
        ),
        Scope.Scope,
        scope,
      )
      const [parent, service, group] = Buffer.concat(
        yield* Stream.runCollect(child.stdout),
      )
        .toString()
        .trim()
        .split(/\s+/)
        .map(Number)
      assert.deepStrictEqual(yield* child.end, { kind: 'exited', code: 7 })
      assert.strictEqual(group, parent)
      assert.isDefined(service)
      assert.isDefined(group)
      assert.isTrue(process.kill(group, 0))
      assert.isTrue(process.kill(service, 0))
      yield* Scope.close(scope, Exit.void)
      assert.throws(() => process.kill(-group, 0), /ESRCH/)
    }),
)

it.live(
  'a delayed reader gets the tail of a full pipe after command cleanup',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({ root: yield* temporary })
      const box = yield* provider.create({ id: 'tail' })
      const scope = yield* Scope.fork(yield* Effect.scope)
      // Why: fill both sides of the duplex buffer before the final line.
      const capacity = 2 * getDefaultHighWaterMark(false)
      const command = yield* Scope.provide(scope)(
        box.spawn(
          [
            process.execPath,
            '-e',
            `process.stdout.write(Buffer.alloc(${capacity})); console.log('last line')`,
          ],
          { env: {} },
        ),
      )
      assert.deepStrictEqual(yield* command.end, { kind: 'exited', code: 0 })
      yield* Scope.close(scope, Exit.void)
      const bytes = Buffer.concat(yield* Stream.runCollect(command.stdout))
      assert.strictEqual(bytes.length, capacity + 10)
      assert.strictEqual(bytes.subarray(-10).toString(), 'last line\n')
    }),
)

it.live(
  'closing a scope does not require a reader for a full output pipe',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
        killDelayMs: 50,
      })
      const box = yield* provider.create({ id: 'full' })
      const child = yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* box.spawn(
            [
              process.execPath,
              '-e',
              `if (!process.stdout.write(Buffer.alloc(1024 * 1024))) console.error('blocked')`,
            ],
            { env: {} },
          )
          assert.strictEqual(yield* firstLine(command.stderr), 'blocked')
          return command
        }),
      )
      assert.strictEqual((yield* child.end).kind, 'signaled')
    }),
)

it.live(
  'waits after escalation before removing the workspace or reporting destruction',
  () =>
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({
        root: yield* temporary,
        killDelayMs: 50,
      })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const box = yield* Effect.provideService(
        provider.create({ id: 'slow' }),
        Scope.Scope,
        scope,
      )
      const child = yield* box.spawn(
        ['/bin/sh', '-c', `trap '' TERM; echo ready; exec /bin/sleep 5`],
        { env: {} },
      )
      yield* Stream.runHead(child.stdout)
      const waiting = yield* Effect.forkChild(box.ended, {
        startImmediately: true,
      })
      const kill = process.kill.bind(process)
      let remaining = 2
      const spy = vi
        .spyOn(process, 'kill')
        .mockImplementation((target, signal) => {
          if (signal === 0 && target < 0) {
            try {
              return kill(target, signal)
            } catch (cause) {
              // Model a descendant that is still exiting after the owner died.
              if (
                (cause as NodeJS.ErrnoException).code === 'ESRCH' &&
                remaining > 0
              ) {
                assert.isTrue(existsSync(box.workspace))
                assert.isUndefined(waiting.pollUnsafe())
                remaining--
                return true
              }
              throw cause
            }
          }
          return kill(target, signal)
        })
      try {
        yield* Scope.close(scope, Exit.void)
        assert.strictEqual((yield* box.ended).reason, 'destroyed')
        assert.strictEqual(remaining, 0)
        assert.isFalse(existsSync(box.workspace))
        assert.deepStrictEqual(yield* child.end, {
          kind: 'signaled',
          signal: 'SIGKILL',
        })
      } finally {
        spy.mockRestore()
      }
    }),
)

it.live('fails closed when the group number stays occupied', () =>
  Effect.gen(function* () {
    const provider = yield* localSandboxProvider({
      root: yield* temporary,
      killDelayMs: 50,
    })
    const scope = yield* Scope.fork(yield* Effect.scope)
    const box = yield* Effect.provideService(
      provider.create({ id: 'occupied' }),
      Scope.Scope,
      scope,
    )
    const child = yield* Effect.provideService(
      box.spawn(['/bin/true'], { env: {} }),
      Scope.Scope,
      scope,
    )
    yield* child.end
    let probes = 0
    const spy = vi
      .spyOn(process, 'kill')
      .mockImplementation((target, signal) => {
        assert.strictEqual(signal, 0)
        assert.isBelow(target, 0)
        if (++probes < 20) return true
        throw Object.assign(new Error('Gone'), { code: 'ESRCH' })
      })
    try {
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(Scope.close(scope, Exit.void))),
      )
      assert.strictEqual((yield* box.ended).reason, 'killed')
      assert.isTrue(existsSync(box.workspace))
      assert.lengthOf(registrations(dirname(box.workspace)), 1)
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
)
