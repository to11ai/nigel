import { spawn, spawnSync } from 'node:child_process'
import { on, once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import {
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { expect, test } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import { freePort } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { directorySignal } from '../helpers/directory.ts'
import { driftOfTask } from '../helpers/fold.ts'

const cli = fileURLToPath(new URL('../../bin/nigel.mjs', import.meta.url))

test('piped input cannot grant trust and JSON reports one startup error', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'up-'))
  const data = join(home.path, 'data')
  const result = /* external deadline: stop a hung trust prompt */ spawnSync(
    process.execPath,
    [cli, 'up', '--data', data, '--json'],
    {
      input: 'yes\n',
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home.path },
      timeout: 10000,
    },
  )
  expect(result.status).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    error: {
      code: 'startup_failed',
      message: expect.stringContaining('--trusted-local'),
    },
  })
  expect(result.stderr).toBe('')
  expect(await readdir(home.path)).toEqual([])
})

async function launch(data: string) {
  const port = await freePort()
  const child = /* external deadline: kill a stalled deployment */ spawn(
    process.execPath,
    [
      cli,
      'up',
      '--data',
      data,
      '--trusted-local',
      '--port',
      String(port),
      '--runs',
      '3',
      '--json',
    ],
    // Keep a piped test deployment out of the test invoker's terminal group.
    {
      detached: true,
      env: { PATH: process.env.PATH, HOME: data },
      timeout: 40000,
      killSignal: 'SIGKILL',
    },
  )
  const closed = once(child, 'close')
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk
  })
  async function output(
    stream: 'stdout' | 'stderr',
    pattern: RegExp,
    limit: number,
  ) {
    const received = () => pattern.test(stream === 'stdout' ? stdout : stderr)
    if (received()) return
    const pipe = child[stream]
    if (!pipe.closed) {
      const signal =
        /* external deadline: no startup or shutdown line */ AbortSignal.timeout(
          limit,
        )
      for await (const _ of on(pipe, 'data', { close: ['close'], signal })) {
        if (received()) return
      }
    }
    throw new Error(`CLI closed ${stream} before ${pattern}`)
  }
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    child,
    closed,
    snapshot: () => output('stdout', /\n/, 10000),
    stopping: () => output('stderr', /Stopping .*runner.*\n/, 14000),
    get stdout() {
      return stdout
    },
    get stderr() {
      return stderr
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGTERM')
      await closed
    },
  }
}

test('reports one usable startup snapshot before SIGINT and closes cleanly', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'up-'))
  await using server = await launch(data.path)
  await server.snapshot()
  expect(JSON.parse(server.stdout)).toMatchObject({
    status: 'ready',
    version: expect.any(String),
    url: server.url,
    data: data.path,
    database: { host: '127.0.0.1', port: expect.any(Number), name: 'postgres' },
    runner: { capacity: 3, recovery_policy: 'trusted_local' },
    notes: expect.arrayContaining([
      expect.stringContaining('nigel apply'),
      expect.stringContaining('Detached work'),
    ]),
    executions: [],
  })
  const token = await readFile(join(data.path, 'token'), 'utf8')
  const response = await fetch(`${server.url}/health`, {
    signal: /* external deadline: hung GET */ AbortSignal.timeout(3000),
    headers: { Authorization: `Bearer ${token}` },
  })
  expect(await response.json()).toEqual({ ok: true })
  server.child.kill('SIGINT')
  expect(await server.closed).toEqual([0, null])
  expect(server.stdout.split('\n')).toHaveLength(2)
  expect(server.stdout).not.toMatch(/[a-f0-9]{64}/)
  expect(server.stderr).toBe('')
}, 20000)

test.each(['SIGINT', 'SIGTERM'] as const)(
  'unwinds initialization on %s without announcing readiness',
  async (signal) => {
    await using data = await mkdtempDisposable(join(tmpdir(), 'up-'))
    await using server = await launch(data.path)
    const config = join(data.path, 'db.json')
    const initializing = () => existsSync(config)
    await directorySignal(data.path, initializing, 10000)
    server.child.kill(signal)
    expect(await server.closed).toEqual([0, null])
    expect(JSON.parse(server.stdout)).toMatchObject({
      error: { code: 'interrupted' },
    })
    expect(await readdir(join(data.path, 'pg'))).not.toContain('postmaster.pid')
  },
  20000,
)

test.each(['SIGINT', 'SIGTERM', 'lock loss', 'forced'] as const)(
  '%s during a non-repeatable action preserves the outcome on restart',
  async (signal) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'up-'))
    const data = join(home.path, 'data')
    const started = join(home.path, 'started')
    await using server = await launch(data)
    await server.snapshot()
    const token = await readFile(join(data, 'token'), 'utf8')
    const api = apiClient(server.port, token)
    const files = {
      'project.yaml': `schema: v1
name: notes
process:
  start: publish
  stages:
    publish:
      environment: desk
      run: |
        echo started >> '${started}'
        exec sleep 90
      repeatable: false
`,
      'environments/desk.yaml': 'sandbox: local\n',
    }
    await writeFile(started, '')
    await Effect.runPromise(api.apply({ files }))
    const { id } = await Effect.runPromise(
      api.createTask({ project: 'notes', title: 'Publish' }),
    )
    const published = () => readFileSync(started, 'utf8').includes('\n')
    await directorySignal(home.path, published, 10000)
    expect(await readFile(started, 'utf8')).toBe('started\n')
    const loss = signal === 'lock loss'
    const { app } = JSON.parse(await readFile(join(data, 'db.json'), 'utf8'))
    const connect = (port: number) =>
      Database.connect(
        `postgres://${app.user}:${app.password}@127.0.0.1:${port}/postgres`,
      )
    if (loss) {
      const { database } = JSON.parse(server.stdout)
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* connect(database.port)
            yield* db.query(
              "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted",
            )
          }),
        ),
      )
    } else if (signal === 'forced') {
      server.child.kill('SIGTERM')
      await server.stopping()
      server.child.kill('SIGINT')
    } else server.child.kill(signal)
    const forced = signal === 'forced'
    expect(await server.closed).toEqual([loss ? 1 : forced ? 130 : 0, null])
    if (loss)
      expect(server.stderr).toMatch(/Lost PostgreSQL ownership.*Restart/)
    else
      expect(server.stderr.trim().split('\n')).toEqual([
        expect.stringMatching(/Stopping \(1\d s\): waiting for runner/),
      ])
    expect(server.stdout.split('\n')).toHaveLength(2)
    expect(server.stderr).not.toMatch(/[a-f0-9]{64}/)
    await using restart = await launch(data)
    await restart.snapshot()
    const snapshot = JSON.parse(restart.stdout)
    expect(snapshot.status).toBe(loss || forced ? 'recovery_required' : 'ready')
    if (loss || forced)
      expect(snapshot.executions).toMatchObject([
        { task: id, attempt: 1, termination_pending: true },
      ])
    else {
      const { events } = await Effect.runPromise(
        apiClient(restart.port, token).events(id),
      )
      expect(JSON.stringify(events)).toContain('outcome_unknown')
    }
    expect(await readFile(started, 'utf8')).toBe('started\n')
    expect(
      await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(connect(snapshot.database.port), (db) =>
            driftOfTask(db, id),
          ),
        ),
      ),
    ).toEqual([])
  },
  40000,
)
