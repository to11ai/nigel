import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect } from '@effect/vitest'
import { Context, Effect } from 'effect'
import { test, vi } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import { parse } from '../../src/cli/commands.ts'
import * as claude from '../../src/harness/claude-code.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { withLocalApi } from '../../src/local/api.ts'
import { withFolder } from '../../src/local/folder.ts'
import * as postgres from '../../src/local/postgres.ts'
import { startDatabase } from '../../src/local/postgres.ts'
import { RunnerApi } from '../../src/runner/api.ts'
import { ToolListenerError } from '../../src/runner/http-tools.ts'
import * as runner from '../../src/runner/runner.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import * as migrations from '../../src/store/migrate.ts'
import { blockedOnLock, blockedSessions } from '../helpers/database.ts'
import { driftOf } from '../helpers/fold.ts'
import { toolCaller } from '../helpers/mcp.ts'
import {
  clearCheckpoint,
  currentTiming,
  type Timing,
} from '../helpers/timing.ts'
import { observeEvent, observeStartup, reservePort } from './startup.ts'

const quiet = { stdout: () => {}, stderr: () => {} }

const it = test.extend('data', async ({ onTestFinished }) => {
  const data = await mkdtempDisposable(join(tmpdir(), 'nigel-runner-'))
  onTestFinished(() => data.remove())
  return data
})

// Why a stopped cluster: runner journeys need fresh credentials and migrations,
// but must acquire the folder and PostgreSQL ownership themselves on every start.
it.beforeEach(async ({ data, signal }) => {
  using _startup = observeStartup()
  await withFolder(data.path, async (folder) => {
    await folder.begin()
    const db = await startDatabase(folder, signal)
    await db.stop()
  })
})

// Why: exercise the real schedules without spending a second per claim.
it.beforeEach(() => {
  const { claimMs, heartbeatMs, batchMs } = defaults.runner
  const { killDelayMs } = defaults.local
  Object.assign(defaults.runner, { claimMs: 50, heartbeatMs: 100, batchMs: 20 })
  Object.assign(defaults.local, { killDelayMs: 50 })
  return () => {
    Object.assign(defaults.runner, { claimMs, heartbeatMs, batchMs })
    Object.assign(defaults.local, { killDelayMs })
  }
})

const startOptions = (data: string, port: number, ...args: string[]) =>
  parse([
    'up',
    '--data',
    data,
    '--port',
    String(port),
    '--trusted-local',
    ...args,
  ])

// Why reopen without a runner: a replacement could claim work before inspection.
const checkStopped = (data: string, heldTask?: string, returnedTask?: string) =>
  withFolder(data, async (folder) => {
    const db = await startDatabase(folder)
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* Database.connect(db.appUrl)
            expect(
              yield* app.query(
                'select task, attempt from runs where holder is not null',
              ),
            ).toEqual(heldTask ? [{ task: heldTask, attempt: 1 }] : [])
            if (returnedTask) {
              expect(
                yield* app.query(
                  'select state, attempt, give_backs, lost_attempts from runs where task = $1',
                  [returnedTask],
                ),
              ).toEqual([
                {
                  state: 'queued',
                  attempt: 1,
                  give_backs: 1,
                  lost_attempts: 0,
                },
              ])
            }
            expect(yield* driftOf(app)).toEqual([])
          }),
        ),
      )
    } finally {
      await db.stop()
    }
  })

const definition = (project: string) => ({
  'project.yaml': `schema: v1
name: ${project}
process:
  start: draft
  stages:
    draft:
      agent: writer
      prompt: Draft a note.
      result: { type: object, properties: { title: { type: string } } }
    review:
      needs: draft
      approval: { who: approver }
`,
  'agents/writer.md': `---
harness: { type: claude-code }
environment: desk
---
Ask for a title.`,
  'environments/desk.yaml': 'sandbox: local\n',
})

it('shares one place across projects, authenticates tools separately and reaches review after an answer', async ({
  data,
  signal,
}) => {
  const port = await reservePort()
  const up = startOptions(data.path, port, '--runs', '1')
  const { username } = userInfo()
  const sessions: EngineTools[] = []
  const fake = await Effect.runPromise(
    fakeHarnessAdapter({
      name: 'claude-code',
      versions: ['1.2.3'],
      script: (turn) => {
        if (sessions.length === 1)
          return [{ type: 'notice', text: 'Drafting' }, { type: 'hang' }]
        return turn === 1
          ? [
              {
                type: 'call',
                name: 'ask',
                args: { questions: [{ text: 'Title?', to: [username] }] },
              },
            ]
          : [
              {
                type: 'call',
                name: 'submit_result',
                args: { result: { title: 'News' } },
              },
            ]
      },
    }),
  )
  using _adapter = vi.spyOn(claude, 'claudeCodeAdapter').mockReturnValue(
    Effect.succeed({
      ...fake,
      engineTools: 'http',
      start: Effect.fnUntraced(function* (spec) {
        sessions.push(spec.tools)
        const call = yield* toolCaller('http', spec.tools)
        return yield* fake.start({ ...spec, tools: { ...spec.tools, call } })
      }),
    }),
  )
  await withLocalApi(up, { ...quiet, signal }, async () => {
    const token = await readFile(join(data.path, 'token'), 'utf8')
    const api = apiClient(port, token)
    const create = async (project: string) => {
      await Effect.runPromise(api.apply({ files: definition(project) }))
      return Effect.runPromise(api.createTask({ project, title: 'Draft' }))
    }
    const first = await create('news')
    const inspect = (id: string) => Effect.runPromise(api.task(id))
    await observeEvent(api, first.id, 'harness.notice', signal)
    const tools = sessions[0]
    if (!tools) throw new Error('No session')
    const request = (credential: string) =>
      fetch(tools.address, {
        headers: { Authorization: `Bearer ${credential}` },
      })
    expect((await request(token)).status).toBe(401)
    expect((await request(tools.token)).status).toBe(405)
    expect(
      await Effect.runPromise(Effect.flip(apiClient(port, tools.token).health)),
    ).toMatchObject({ status: 401 })
    const second = await create('notes')
    expect((await inspect(second.id)).queuedRun?.waitsForPlace).toBe(true)
    expect(
      (await Effect.runPromise(api.events(second.id))).events.map(
        (event) => event.type,
      ),
    ).toEqual(['task.created', 'stage.entered', 'run.queued'])
    await Effect.runPromise(api.cancel(first.id))
    await observeEvent(api, second.id, 'question.asked', signal)
    expect((await inspect(second.id)).questions).toHaveLength(1)
    await Effect.runPromise(api.answer(second.id, 1, { text: 'News' }))
    await observeEvent(api, second.id, 'gate.opened', signal)
    expect((await inspect(second.id)).gates).toHaveLength(1)
    expect(
      (await Effect.runPromise(api.gate(second.id, 'review'))).subject,
    ).toEqual({ title: 'News' })
    const third = await Effect.runPromise(
      api.createTask({ project: 'news', title: 'Another note' }),
    )
    await observeEvent(api, third.id, 'question.asked', signal)
    expect((await inspect(third.id)).questions).toHaveLength(1)
    expect(await readdir(join(data.path, 'transcripts'))).toHaveLength(2)
  })
  expect(await readdir(join(data.path, 'transcripts'))).toHaveLength(3)
  await checkStopped(data.path)
})

it('unwinds tool and runner failures without dispatching queued work', async ({
  data,
  signal,
}) => {
  const port = await reservePort()
  const up = startOptions(data.path, port)
  const ready = vi.fn(async () => {})
  const start = runner.startRunner
  using paused = vi
    .spyOn(runner, 'startRunner')
    .mockImplementationOnce((id, env, places) =>
      start(id, env, places, Effect.never),
    )
  const io = { ...quiet, signal }
  const { api, id } = await withLocalApi(up, io, async () => {
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    const files = definition('private')
    files['agents/writer.md'] = files['agents/writer.md'].replace(
      'type: claude-code',
      'type: claude-code, auth: MISSING',
    )
    await Effect.runPromise(api.apply({ files }))
    const { id } = await Effect.runPromise(
      api.createTask({ project: 'private', title: 'Draft' }),
    )
    return { api, id }
  })
  using _tools = vi
    .spyOn(ToolServer, 'httpWithLimit')
    .mockReturnValueOnce(
      Effect.fail(
        new ToolListenerError({ message: 'Cannot listen', cause: undefined }),
      ),
    )
  await expect(withLocalApi(up, io, ready)).rejects.toThrow('Cannot listen')
  let address = ''
  const make = RunnerApi.make
  const claim = vi.fn()
  using _claims = vi.spyOn(RunnerApi, 'make').mockImplementationOnce((form) =>
    make({
      ...form,
      claim: (input) =>
        Effect.andThen(
          Effect.sync(() => claim()),
          form.claim(input),
        ),
    }),
  )
  paused.mockImplementationOnce((...args) =>
    Effect.gen(function* () {
      const tools = yield* (yield* ToolServer).open(() =>
        Effect.die('Unexpected call'),
      )
      address = tools.address
      yield* start(...args)
      expect((yield* Effect.orDie(api.task(id))).queuedRun).not.toBeNull()
      return yield* Effect.die(new Error('Cannot start runner'))
    }),
  )
  await expect(withLocalApi(up, io, ready)).rejects.toThrow(
    'Cannot start runner',
  )
  expect(claim).not.toHaveBeenCalled()
  expect(ready).not.toHaveBeenCalled()
  expect(address).toMatch(/^http:\/\/127\.0\.0\.1:/)
  await expect(fetch(address)).rejects.toThrow()
  await withLocalApi(up, io, async () => {
    await Effect.runPromise(api.wait(id), { signal })
    expect((await Effect.runPromise(api.task(id))).reason).toBe(
      'run_failed:secret_missing',
    )
  })
  await checkStopped(data.path)
})

it.for([true, false])(
  'reports pending work without cutting off a slow stop (terminal: %s)',
  async (errorTty, { data, signal }) => {
    const port = await reservePort()
    const up = startOptions(data.path, port)
    const lines: string[] = []
    const io = {
      ...quiet,
      signal,
      errorTty,
      stderr: (line: string) => lines.push(line),
    }
    const start = runner.startRunner
    const draining = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    using _runner = vi
      .spyOn(runner, 'startRunner')
      .mockImplementationOnce((...args) =>
        Effect.map(start(...args), (running) => ({
          ...running,
          stop: Effect.andThen(
            Effect.promise(() => {
              draining.resolve()
              return release.promise
            }),
            running.stop,
          ),
        })),
      )
    signal.addEventListener('abort', () => release.resolve(), { once: true })
    const stopped = withLocalApi(up, io, async () => {
      vi.useFakeTimers({
        toFake: ['setInterval', 'clearInterval', 'performance'],
      })
    })
    try {
      await Promise.race([draining.promise, stopped])
      vi.advanceTimersByTime(9999)
      expect(lines).toEqual([])
      vi.advanceTimersByTime(1)
      expect(lines).toEqual([expect.stringMatching(/10 s.*runner/)])
      vi.advanceTimersByTime(60_000)
      if (errorTty) expect(lines.at(-1)).toMatch(/70 s.*runner/)
      else expect(lines).toHaveLength(1)
      const api = apiClient(
        port,
        await readFile(join(data.path, 'token'), 'utf8'),
      )
      await expect(
        Effect.runPromise(
          Effect.flip(api.apply({ files: definition('late') })),
        ),
      ).resolves.toMatchObject({ status: 503 })
    } finally {
      release.resolve()
      try {
        await stopped
      } finally {
        vi.useRealTimers()
      }
    }
  },
)

it('cancels a blocked migration, releases PostgreSQL and starts again immediately', async ({
  data,
  signal,
}) => {
  const up = startOptions(data.path, await reservePort())
  const controller = new AbortController()
  using _migration = vi.spyOn(migrations, 'migrate').mockReturnValueOnce(
    Effect.gen(function* () {
      const db = yield* Database
      return yield* db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.query('select pg_advisory_xact_lock(42)')
          yield* Effect.forkChild(
            db.transaction((waiting) =>
              waiting.query('select pg_advisory_xact_lock(42)'),
            ),
          )
          yield* blockedOnLock(db)
          controller.abort('SIGTERM')
          return yield* Effect.never
        }),
      )
    }),
  )
  const ready = vi.fn(async () => {})
  await expect(
    withLocalApi(
      up,
      { ...quiet, signal: AbortSignal.any([signal, controller.signal]) },
      ready,
    ),
  ).rejects.toBe('SIGTERM')
  expect(ready).not.toHaveBeenCalled()
  await expect(
    readFile(join(data.path, 'pg', 'postmaster.pid')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await withLocalApi(up, { ...quiet, signal }, ready)
  expect(ready).toHaveBeenCalledOnce()
})

it.for([
  'restart snapshot',
  'unwanted transcripts',
  'first claim',
  'first claim on ownership loss',
  'next claim with a live attempt',
  'heartbeat on ownership loss',
])('cancels a blocked read: %s', async (phase, { data, signal }) => {
  const port = await reservePort()
  const up = startOptions(data.path, port)
  const controller = new AbortController()
  const startup = phase === 'restart snapshot'
  const heartbeat = phase === 'heartbeat on ownership loss'
  const live = heartbeat || phase === 'next claim with a live attempt'
  const table = heartbeat
    ? 'runs'
    : phase === 'unwanted transcripts'
      ? 'transcripts'
      : 'unresolved_executions'
  // Why the migration role: the application cannot lock transcripts exclusively.
  using migration = vi.spyOn(Database, 'layer')
  const release = new AbortController()
  const checkpoint: NonNullable<Timing['checkpoint']> = {
    step: 'blocked.startup',
    stage: null,
    run: null,
    attempt: null,
  }
  const timing = currentTiming.getStore()
  if (timing) timing.checkpoint = checkpoint
  const locked = Promise.withResolvers<Statements>()
  let holding: Promise<void> | undefined
  const lock = async () => {
    checkpoint.step = 'blocked.lock'
    const [address] = migration.mock.calls[0] ?? []
    if (!address) throw new Error('Missing migration connection')
    const acquired = Promise.withResolvers<void>()
    holding = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.connect(address)
          return yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.query(`lock table ${table} in access exclusive mode`)
              locked.resolve(tx)
              checkpoint.step = 'blocked.query'
              acquired.resolve()
              return yield* Effect.never
            }),
          )
        }),
      ),
      { signal: AbortSignal.any([signal, release.signal]) },
    ).catch((error) => {
      if (!release.signal.aborted) acquired.reject(error)
    })
    await acquired.promise
  }
  const open = postgres.startDatabase
  using _db = vi
    .spyOn(postgres, 'startDatabase')
    .mockImplementationOnce(async (...args) => {
      const db = await open(...args)
      try {
        if (startup) await lock()
        return db
      } catch (error) {
        await db.stop()
        throw error
      }
    })
  // Why before initialization: admission and control both read on their first tick.
  const start = runner.startRunner
  using _runner = vi.spyOn(runner, 'startRunner')
  if (!startup && !live) {
    _runner.mockImplementationOnce((...args) =>
      Effect.andThen(Effect.promise(lock), start(...args)),
    )
  }
  const prompted = Promise.withResolvers<void>()
  const fake = await Effect.runPromise(
    fakeHarnessAdapter({
      name: 'claude-code',
      versions: ['1.2.3'],
      script: () => {
        prompted.resolve()
        return [{ type: 'hang' }]
      },
    }),
  )
  using _adapter = vi
    .spyOn(claude, 'claudeCodeAdapter')
    .mockReturnValue(Effect.succeed(fake))
  let task: string | undefined
  const ready = vi.fn(async () => new Promise<void>(() => {}))
  const starting = withLocalApi(
    up,
    { ...quiet, signal: AbortSignal.any([signal, controller.signal]) },
    async (start) => {
      if (live) {
        checkpoint.step = 'blocked.firstPrompt'
        if (start.status !== 'ready') throw new Error('Not ready')
        const api = apiClient(
          port,
          await readFile(join(data.path, 'token'), 'utf8'),
        )
        await Effect.runPromise(api.apply({ files: definition('news') }))
        task = (
          await Effect.runPromise(
            api.createTask({ project: 'news', title: 'Draft' }),
          )
        ).id
        await prompted.promise
        expect(fake.record[0]?.messages).toHaveLength(1)
        await lock()
        // Why invalidate admission: the next claim must refresh its snapshot.
        if (!heartbeat) Context.get(start.services, Admission).hold(task)()
      }
      return ready()
    },
  ).catch((error) => {
    locked.reject(error)
    return error
  })
  try {
    const expected = phase.startsWith('first claim') ? 2 : 1
    const tx = await locked.promise
    await Effect.runPromise(
      blockedSessions(
        Effect.andThen(
          tx.query('select pg_stat_clear_snapshot()'),
          tx.query(
            `select 1 from pg_stat_activity where wait_event_type = 'Lock'
                and pg_backend_pid() = any(pg_blocking_pids(pid))
                and query like any ($1)`,
            [
              // Why two: the lock can land after a heartbeat read its runs.
              heartbeat
                ? [
                    'select id, task, attempt from runs where id = any%',
                    'select state, stage, entry%from runs%for update',
                  ]
                : phase === 'unwanted transcripts'
                  ? ['%from transcripts t join runs%']
                  : ['%from unresolved_executions%'],
            ],
          ),
        ),
        expected,
      ),
    )
    clearCheckpoint()
    const loss = heartbeat || phase === 'first claim on ownership loss'
    if (loss) await Effect.runPromise(terminateOwner(tx))
    else controller.abort('SIGTERM')
    if (loss)
      expect(await starting).toMatchObject({
        message: expect.stringMatching(/Lost PostgreSQL ownership/),
      })
    else expect(await starting).toBe('SIGTERM')
    await expect(
      readFile(join(data.path, 'pg', 'postmaster.pid')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(ready).toHaveBeenCalledTimes(startup ? 0 : 1)
  } finally {
    controller.abort()
    release.abort()
    await holding
    await starting
  }
  if (live) {
    expect(fake.record[0]?.ended).toBe(true)
    expect(task).toBeDefined()
    if (heartbeat) await checkStopped(data.path, task)
    else await checkStopped(data.path, undefined, task)
    return
  }
  await withLocalApi(up, { ...quiet, signal }, async (start) => {
    expect(start.status).toBe('ready')
  })
})

const terminateOwner = (app: Statements) =>
  app
    .query(
      `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted`,
    )
    .pipe(Effect.orDie)

it.for(['service', 'give-back'])(
  'stops execution and leaves uncertainty after lock loss during %s',
  async (phase, { data, signal }) => {
    const port = await reservePort()
    const up = startOptions(data.path, port)
    const controller = new AbortController()
    const health = `http://127.0.0.1:${port}/health`
    let reachableDuringCleanup: boolean | undefined
    const prompted = Promise.withResolvers<void>()
    const fake = await Effect.runPromise(
      fakeHarnessAdapter({
        name: 'claude-code',
        versions: ['1.2.3'],
        script: () => {
          prompted.resolve()
          return [{ type: 'hang' }]
        },
        cleanup: Effect.promise(async () => {
          reachableDuringCleanup = await fetch(health).then(
            () => true,
            () => false,
          )
        }),
      }),
    )
    using _adapter = vi
      .spyOn(claude, 'claudeCodeAdapter')
      .mockReturnValue(Effect.succeed(fake))
    let app: Database['Service']
    const make = RunnerApi.make
    const giveBack = vi.fn(() =>
      Effect.andThen(terminateOwner(app), Effect.never),
    )
    using _api = vi
      .spyOn(RunnerApi, 'make')
      .mockImplementationOnce((form) => make({ ...form, giveBack }))
    let id = ''
    await expect(
      withLocalApi(
        up,
        { ...quiet, signal: AbortSignal.any([signal, controller.signal]) },
        async (start) => {
          if (start.status !== 'ready') throw new Error('Not ready')
          app = Context.get(start.services, Database)
          const api = apiClient(
            port,
            await readFile(join(data.path, 'token'), 'utf8'),
          )
          await Effect.runPromise(api.apply({ files: definition('news') }))
          id = (
            await Effect.runPromise(
              api.createTask({ project: 'news', title: 'Draft' }),
            )
          ).id
          await prompted.promise
          expect(fake.record[0]?.messages).toHaveLength(1)
          if (phase === 'service') await Effect.runPromise(terminateOwner(app))
          else controller.abort('SIGINT')
          await new Promise<void>(() => {})
        },
      ),
    ).rejects.toThrow(/Lost PostgreSQL ownership.*Restart/)
    expect(fake.record[0]?.ended).toBe(true)
    expect(reachableDuringCleanup).toBe(phase === 'give-back')
    expect(giveBack).toHaveBeenCalledTimes(phase === 'service' ? 0 : 1)
    await expect(fetch(health)).rejects.toThrow()
    await checkStopped(data.path, id)
    const workspace = await withLocalApi(
      up,
      { ...quiet, signal },
      async (start) => {
        expect(start.status).toBe('recovery_required')
        expect(start.executions).toMatchObject([
          { task: id, attempt: 1, held: false, terminationPending: true },
        ])
        const api = apiClient(
          port,
          await readFile(join(data.path, 'token'), 'utf8'),
        )
        const [execution] = (await Effect.runPromise(api.recovery(id)))
          .executions
        if (!execution?.inspection) throw new Error('Missing inspection')
        await Effect.runPromise(api.cancel(id))
        await Effect.runPromise(
          api.acceptRisk(id, {
            inspection: execution.inspection.cursor,
            note: 'Checked the machine.',
          }),
        )
        return join(data.path, 'workspaces', `${execution.run}-1`)
      },
    )
    await mkdir(workspace, { recursive: true })
    const mark = join(workspace, '.nigel-sandbox')
    await writeFile(mark, '')
    await withLocalApi(up, { ...quiet, signal }, async (start) => {
      expect(start.status).toBe('ready')
      expect(start.executions).toMatchObject([
        { task: id, terminationPending: false, cleanupPending: true },
      ])
      expect(await readFile(mark, 'utf8')).toBe('')
    })
  },
)

it('reports lock loss even after the last runner report', async ({
  data,
  signal,
}) => {
  const up = startOptions(data.path, await reservePort())
  const open = postgres.startDatabase
  using _db = vi
    .spyOn(postgres, 'startDatabase')
    .mockImplementationOnce(async (folder) => {
      const db = await open(folder)
      return {
        ...db,
        stop: async () => {
          try {
            await Effect.runPromise(
              Effect.scoped(
                Effect.flatMap(Database.connect(db.appUrl), terminateOwner),
              ),
            )
            await db.ownership
          } finally {
            await db.stop()
          }
        },
      }
    })
  await expect(
    withLocalApi(up, { ...quiet, signal }, async () => {}),
  ).rejects.toThrow(/Lost PostgreSQL ownership.*Restart/)
})

it('keeps four default places available after a missing setup tool', async ({
  data,
  signal,
}) => {
  using _startup = observeStartup()
  const port = await reservePort()
  const up = startOptions(data.path, port)
  using _adapter = vi.spyOn(claude, 'claudeCodeAdapter').mockReturnValue(
    fakeHarnessAdapter({
      name: 'claude-code',
      versions: ['1.2.3'],
      script: () => [{ type: 'hang' }],
    }),
  )
  await withLocalApi(up, { ...quiet, signal }, async () => {
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    const files = definition('notes')
    files['environments/desk.yaml'] += 'setup: [./missing-tool]\n'
    await Effect.runPromise(api.apply({ files }))
    const create = (title: string) =>
      Effect.runPromise(api.createTask({ project: 'notes', title }))
    const failed = await create('Missing tool')
    await Effect.runPromise(api.apply({ files: definition('notes') }))
    const tasks: string[] = []
    for (let n = 1; n <= 5; n++) tasks.push((await create(`Note ${n}`)).id)
    await Effect.runPromise(api.wait(failed.id), { signal })
    expect((await Effect.runPromise(api.task(failed.id))).reason).toBe(
      'run_failed:setup_failed',
    )
    await Promise.all(
      tasks
        .slice(0, 4)
        .map((id) => observeEvent(api, id, 'run.started', signal)),
    )
    expect(
      await Promise.all(
        tasks.map(async (id) => {
          const view = await Effect.runPromise(api.task(id))
          return view.queuedRun?.waitsForPlace ? 'full' : view.run?.state
        }),
      ),
    ).toEqual(['running', 'running', 'running', 'running', 'full'])
  })
  await checkStopped(data.path)
})
