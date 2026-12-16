import { mkdtempDisposable, readdir, readFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import { parseUp } from '../../src/cli/commands.ts'
import * as claude from '../../src/harness/claude-code.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { withLocalApi } from '../../src/local/api.ts'
import { withFolder } from '../../src/local/folder.ts'
import * as postgres from '../../src/local/postgres.ts'
import { freePort, startDatabase } from '../../src/local/postgres.ts'
import { ToolListenerError } from '../../src/runner/http-tools.ts'
import * as runner from '../../src/runner/runner.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { Database } from '../../src/store/database.ts'
import { driftOf } from '../helpers/fold.ts'
import { toolCaller } from '../helpers/mcp.ts'

const quiet = { stdout: () => {}, stderr: () => {} }
const startOptions = (data: string, port: number, ...args: string[]) =>
  parseUp([
    'up',
    '--data',
    data,
    '--port',
    String(port),
    '--trusted-local',
    ...args,
  ])

// Check the final reports before any replacement runner can claim work.
const checkStopped = (data: string) =>
  withFolder(data, async (folder) => {
    const db = await startDatabase(folder)
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* Database.connect(db.appUrl)
            expect(
              yield* app.query('select id from runs where holder is not null'),
            ).toEqual([])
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

it('shares one place across projects, authenticates tools separately and reaches review after an answer', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-runner-'))
  const port = await freePort()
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
  await withLocalApi(up, quiet, async () => {
    const token = await readFile(join(data.path, 'token'), 'utf8')
    const api = apiClient(port, token)
    const create = async (project: string) => {
      await Effect.runPromise(api.apply({ files: definition(project) }))
      return Effect.runPromise(api.createTask({ project, title: 'Draft' }))
    }
    const first = await create('news')
    const inspect = (id: string) => Effect.runPromise(api.task(id))
    await expect
      .poll(
        async () =>
          (await Effect.runPromise(api.events(first.id))).events.map(
            (e) => e.type,
          ),
        { timeout: 5000 },
      )
      .toContain('harness.notice')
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
    await expect
      .poll(async () => (await inspect(second.id)).questions, { timeout: 5000 })
      .toHaveLength(1)
    await Effect.runPromise(api.answer(second.id, 1, { text: 'News' }))
    await expect
      .poll(async () => (await inspect(second.id)).gates, { timeout: 5000 })
      .toHaveLength(1)
    expect(
      (await Effect.runPromise(api.gate(second.id, 'review'))).subject,
    ).toEqual({ title: 'News' })
    const third = await Effect.runPromise(
      api.createTask({ project: 'news', title: 'Another note' }),
    )
    await expect
      .poll(async () => (await inspect(third.id)).questions, { timeout: 5000 })
      .toHaveLength(1)
    expect(await readdir(join(data.path, 'transcripts'))).toHaveLength(2)
  })
  expect(await readdir(join(data.path, 'transcripts'))).toHaveLength(3)
  await checkStopped(data.path)
}, 20000)

it('unwinds tool and runner failures without dispatching queued work', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-start-'))
  const port = await freePort()
  const up = startOptions(data.path, port)
  const ready = vi.fn(async () => {})
  const start = runner.startRunner
  using paused = vi
    .spyOn(runner, 'startRunner')
    .mockImplementationOnce((id, env, places) =>
      start(id, env, places, Effect.never),
    )
  const { api, id } = await withLocalApi(up, quiet, async () => {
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
  await expect(withLocalApi(up, quiet, ready)).rejects.toThrow('Cannot listen')
  let address = ''
  paused.mockImplementationOnce((...args) =>
    Effect.gen(function* () {
      const tools = yield* (yield* ToolServer).open(() =>
        Effect.die('Unexpected call'),
      )
      address = tools.address
      yield* start(...args)
      yield* Effect.sleep(100)
      expect((yield* Effect.orDie(api.task(id))).queuedRun).not.toBeNull()
      return yield* Effect.die(new Error('Cannot start runner'))
    }),
  )
  await expect(withLocalApi(up, quiet, ready)).rejects.toThrow(
    'Cannot start runner',
  )
  expect(ready).not.toHaveBeenCalled()
  expect(address).toMatch(/^http:\/\/127\.0\.0\.1:/)
  await expect(fetch(address)).rejects.toThrow()
  await withLocalApi(up, quiet, async () => {
    await expect
      .poll(async () => (await Effect.runPromise(api.task(id))).reason, {
        timeout: 5000,
      })
      .toBe('run_failed:secret_missing')
  })
  await checkStopped(data.path)
}, 20000)

it('interrupts a draining runner when database ownership is lost', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-drain-'))
  const up = startOptions(data.path, await freePort())
  const ownership = Promise.withResolvers<'lost'>()
  const open = postgres.startDatabase
  using _db = vi
    .spyOn(postgres, 'startDatabase')
    .mockImplementationOnce(async (folder) => ({
      ...(await open(folder)),
      ownership: ownership.promise,
    }))
  const start = runner.startRunner
  let interrupted = false
  using _runner = vi
    .spyOn(runner, 'startRunner')
    .mockImplementationOnce((...args) =>
      Effect.map(start(...args), (running) => ({
        ...running,
        stop: Effect.gen(function* () {
          ownership.resolve('lost')
          yield* Effect.sleep(1000)
          yield* running.stop
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true
            }),
          ),
        ),
      })),
    )
  await expect(withLocalApi(up, quiet, async () => {})).rejects.toThrow(
    /Lost PostgreSQL ownership/,
  )
  expect(interrupted).toBe(true)
  await withLocalApi(up, quiet, async () => {})
}, 20000)

it('keeps four default places available after a missing setup tool', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-places-'))
  const port = await freePort()
  const up = startOptions(data.path, port)
  using _adapter = vi.spyOn(claude, 'claudeCodeAdapter').mockReturnValue(
    fakeHarnessAdapter({
      name: 'claude-code',
      versions: ['1.2.3'],
      script: () => [{ type: 'hang' }],
    }),
  )
  await withLocalApi(up, quiet, async () => {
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
    await expect
      .poll(async () => (await Effect.runPromise(api.task(failed.id))).reason, {
        timeout: 5000,
      })
      .toBe('run_failed:setup_failed')
    await expect
      .poll(
        async () =>
          Promise.all(
            tasks.map(async (id) => {
              const view = await Effect.runPromise(api.task(id))
              return view.queuedRun?.waitsForPlace ? 'full' : view.run?.state
            }),
          ),
        { timeout: 10000, interval: 250 },
      )
      .toEqual(['running', 'running', 'running', 'running', 'full'])
  })
  await checkStopped(data.path)
}, 25000)
