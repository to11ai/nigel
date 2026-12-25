import {
  chmod,
  link,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  readlink,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { get } from 'node:http'
import { Server } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from '@effect/vitest'
import { Context, Effect } from 'effect'
import { beforeEach, test, vi } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import * as server from '../../src/api/server.ts'
import { parse } from '../../src/cli/commands.ts'
import { AskablePeople } from '../../src/engine/people.ts'
import { withLocalApi } from '../../src/local/api.ts'
import { freePort } from '../../src/local/postgres.ts'
import * as blobs from '../../src/runner/blobs.ts'
import * as transcripts from '../../src/runner/transcripts.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { deletedTranscripts } from '../../src/store/transcripts.ts'
import { queuedRun, succeed } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice } from '../helpers/store.ts'
import { observeEvent, observeStartup, reservePort } from './startup.ts'

const quiet = { stdout: () => {}, stderr: () => {} }

// Why: a second inspection would otherwise take the entire suite ceiling.
beforeEach(() => {
  const { killDelayMs } = defaults.local
  Object.assign(defaults.local, { killDelayMs: 50 })
  return () => {
    Object.assign(defaults.local, { killDelayMs })
  }
})

// Why a stopped deployment: a restart must keep the token of the first launch,
// and cases that start several times need not spend their own time on initdb.
const restart = test.extend(
  'deployment',
  async ({ signal, onTestFinished }) => {
    const startup = observeStartup()
    onTestFinished(() => startup.dispose())
    const data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
    onTestFinished(() => data.remove())
    const port = await reservePort()
    const file = join(data.path, 'token')
    const io = { ...quiet, signal }
    return await withLocalApi(start(data.path, port), io, async () => {
      const token = await readFile(file, 'utf8')
      const mode = (await stat(file)).mode & 0o777
      const health = await Effect.runPromise(apiClient(port, token).health, {
        signal,
      })
      return { path: data.path, io, file, token, mode, health }
    })
  },
)

// Why beforeEach: an automatic fixture runs before the timing context exists
// and can fail before Vitest enters the scope that runs onTestFinished.
restart.beforeEach(({ deployment: _deployment }) => {})

restart(
  'serves authenticated inspection on the default port with one private token across starts',
  async ({ deployment, signal }) => {
    const { path, io, file, token, mode, health } = deployment
    const up = parse(['up', '--data', path, '--trusted-local'])
    const api = apiClient(4646, token)
    expect(mode).toBe(0o600)
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    expect(health).toEqual({ ok: true })
    await withLocalApi(up, io, async () => {
      expect(await Effect.runPromise(api.listTasks(), { signal })).toEqual({
        tasks: [],
      })
    })
    const retry = () => withLocalApi(up, io, async () => {})
    await chmod(file, 0)
    await expect(retry()).rejects.toThrow(/token/)
    await chmod(file, 0o600)
    await writeFile(file, 'z'.repeat(64))
    await expect(retry()).rejects.toThrow(/Malformed.*token/)
    await unlink(file)
    await expect(retry()).rejects.toThrow(/Missing token/)
  },
)

const start = (data: string, port: number) =>
  parse(['up', '--data', data, '--port', String(port), '--trusted-local'])

it('settles a cancelled dependency without a separate worker only while ready', async ({
  onTestFinished,
  signal,
}) => {
  const { checkMs } = defaults.lease
  const { claimMs } = defaults.runner
  Object.assign(defaults.lease, { checkMs: 100 })
  onTestFinished(() => {
    Object.assign(defaults.lease, { checkMs })
    Object.assign(defaults.runner, { claimMs })
  })
  // Why statements: a worker started by any path must look for due actions.
  const statements: string[] = []
  const connect = Database.connect
  using _connect = vi.spyOn(Database, 'connect').mockImplementation((address) =>
    Effect.map(connect(address), (pool) =>
      Database.of({
        ...pool,
        transaction: (body) =>
          pool.transaction((tx) =>
            body({
              query: (text, parameters) => {
                statements.push(text)
                return tx.query(text, parameters)
              },
            }),
          ),
      }),
    ),
  )
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await reservePort()
  const up = start(data.path, port)
  const { api, held, blocked } = await withLocalApi(
    up,
    { ...quiet, signal },
    async (boot) => {
      if (boot.status !== 'ready') throw new Error('Unexpected hold')
      const api = apiClient(
        port,
        await readFile(join(data.path, 'token'), 'utf8'),
      )
      const files = await Effect.runPromise(fixtureFiles)
      await Effect.runPromise(api.apply({ files }))
      const project = 'issue-to-pr'
      const need = await Effect.runPromise(
        api.createTask({ project, title: 'Plan' }),
      )
      const task = await Effect.runPromise(
        api.createTask({ project, title: 'Build', needs: [need.id] }),
      )
      await Effect.runPromise(api.cancel(need.id))
      const event = await observeEvent(
        api,
        task.id,
        'task.needs_decision',
        signal,
      )
      expect(event).toMatchObject({
        type: 'task.needs_decision',
        payload: { reason: 'needed_task_cancelled' },
      })
      const held = await Effect.runPromise(
        api.createTask({ project, title: 'Review' }),
      )
      const blocked = await Effect.runPromise(
        api.createTask({ project, title: 'Publish', needs: [held.id] }),
      )
      await Effect.runPromise(Effect.provide(claimed, boot.services))
      return { api, held, blocked }
    },
  )
  const due = expect.stringContaining('from background')
  expect(statements).toContainEqual(due)
  statements.length = 0
  // Why shorter: work that waits one check or claim interval must also show
  // before the hold ends.
  Object.assign(defaults.lease, { checkMs: 1 })
  Object.assign(defaults.runner, { claimMs: 1 })
  await withLocalApi(up, quiet, async (boot) => {
    expect(boot.status).toBe('recovery_required')
    const sent = vi.fn()
    expect(
      await Effect.runPromise(
        Effect.flip(
          api.createTask(
            {
              project: 'issue-to-pr',
              title: 'Input on hold',
              files: [{ path: 'clip', size: 1, bytes: [Buffer.of(255)] }],
            },
            sent,
          ),
        ),
      ),
    ).toMatchObject({ status: 503 })
    expect(sent).not.toHaveBeenCalled()
    await Effect.runPromise(api.cancel(held.id))
    expect(
      (await Effect.runPromise(api.events(blocked.id))).events.map(
        (event) => event.type,
      ),
    ).toEqual(['task.created', 'task.blocked'])
  })
  expect(statements).not.toHaveLength(0)
  expect(statements).not.toContainEqual(due)
})

it('authenticates reads, streams and downloads and queues work as the OS user without dispatch', async ({
  signal,
}) => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await reservePort()
  const up = start(data.path, port)
  const id = await withLocalApi(up, quiet, async (start) => {
    expect(start.status).toBe('ready')
    expect(start.executions).toEqual([])
    const token = await readFile(join(data.path, 'token'), 'utf8')
    const origin = `http://127.0.0.1:${port}`
    const authorization = `Bearer ${token}`
    for (const [path, authenticated] of [
      ['/health', 200],
      ['/tasks/absent/events/stream', 404],
      ['/tasks/absent/files/bad', 400],
    ] as const) {
      const status = (headers: Record<string, string>) =>
        new Promise<number | undefined>((resolve, reject) => {
          get(origin + path, { headers }, (reply) => {
            reply.resume()
            resolve(reply.statusCode)
          }).on('error', reject)
        })
      expect(await status({ authorization, host: `localhost:${port}` })).toBe(
        403,
      )
      expect(await status({ authorization, origin: 'null' })).toBe(403)
      expect(await status({})).toBe(401)
      expect(await status({ authorization: 'Bearer other' })).toBe(401)
      expect(await status({ authorization, origin })).toBe(authenticated)
    }
    const api = apiClient(port, token)
    const files = await Effect.runPromise(fixtureFiles)
    await Effect.runPromise(api.apply({ files }))
    const secret = Buffer.from(token)
    expect(
      await Effect.runPromise(
        Effect.flip(
          api.createTask({
            project: 'issue-to-pr',
            title: 'Private',
            files: [{ path: 'clip', size: secret.length, bytes: [secret] }],
          }),
        ),
      ),
    ).toMatchObject({ status: 422, error: { code: 'secret_in_input' } })
    const created = await Effect.runPromise(
      api.createTask({
        project: 'issue-to-pr',
        title: `Plan ${token}`,
        files: [
          { path: 'clip', size: 3, bytes: [Buffer.of(0, 255), Buffer.of(13)] },
        ],
        creationRef: 'a1234567-1234-4321-8123-123456789abc',
      }),
    )
    const { username } = userInfo()
    expect(created.number).toBe(1)
    expect(created.masking).toEqual({ replacements: 1 })
    if (start.status !== 'ready') throw new Error('Unexpected hold')
    const people = Context.get(start.services, AskablePeople)
    expect(await Effect.runPromise(people.names(created.id))).toEqual([
      username,
    ])
    expect(
      (await Effect.runPromise(api.events(created.id))).events[0]?.actor,
    ).toEqual({ kind: 'user', id: username, name: username })
    return created.id
  })
  const dir = join(data.path, 'blobs', id)
  const [retained] = await readdir(dir)
  assert.isDefined(retained)
  await link(
    join(dir, retained),
    join(dir, 'b1234567-1234-4321-8123-123456789abc'),
  )
  await writeFile(join(dir, 'a1234567-1234-4321-8123-123456789abc'), 'partial')
  await writeFile(join(dir, 'f'.repeat(64)), 'unreferenced')
  await link(
    join(dir, 'f'.repeat(64)),
    join(dir, 'c1234567-1234-4321-8123-123456789abc'),
  )
  const recovered = Promise.withResolvers<void>()
  const local = blobs.localBlobs
  using _blobs = vi
    .spyOn(blobs, 'localBlobs')
    .mockImplementationOnce((...args) => {
      const store = local(...args)
      return {
        ...store,
        recover: (actions) =>
          Effect.tap(store.recover(actions), () =>
            Effect.sync(recovered.resolve),
          ),
      }
    })
  await withLocalApi(up, { ...quiet, signal }, async (start) => {
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    expect((await Effect.runPromise(api.task(id))).queuedRun).not.toBeNull()
    await recovered.promise
    expect(await readdir(dir)).toEqual([retained])
    expect((await stat(join(dir, retained))).nlink).toBe(1)
    expect(await readFile(join(dir, retained))).toEqual(Buffer.of(0, 255, 13))
    if (start.status !== 'ready') throw new Error('Unexpected hold')
    expect(
      (await Effect.runPromise(Effect.provide(claimed, start.services))).task,
    ).toBe(id)
  })
})

it('finishes a missing object on restart and removes its late copy only', async ({
  signal,
}) => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await reservePort()
  const up = start(data.path, port)
  const root = join(data.path, 'transcripts')
  const { address, wanted } = await withLocalApi(up, quiet, async (boot) => {
    if (boot.status !== 'ready') throw new Error('Unexpected hold')
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* api.apply({ files: yield* fixtureFiles })
        const project = 'issue-to-pr'
        const task = yield* api.createTask({ project, title: 'Plan' })
        const address = { run: yield* queuedRun(task.id), attempt: 1 }
        yield* succeed(task.id, { plan: 'Check the port.' })
        const keep = yield* api.createTask({ project, title: 'Build' })
        const wanted = join(root, `${yield* queuedRun(keep.id)}.1.gz`)
        yield* succeed(keep.id, { plan: 'Add a test.' })
        const spec = (yield* readThread(yield* Database, task.id)).find(
          (e) => e.type === 'run.spec',
        )
        yield* removePayload(task.id, spec?.cursor ?? '', 'Private.', alice)
        return { address, wanted }
      }).pipe(Effect.provide(boot.services)),
    )
  })
  await mkdir(root, { recursive: true })
  await writeFile(wanted, 'keep')
  const listed = Promise.withResolvers<void>()
  const removed = Promise.withResolvers<void>()
  const local = transcripts.localTranscripts
  using objects = vi.spyOn(transcripts, 'localTranscripts')
  objects.mockImplementationOnce((root) => {
    const store = local(root)
    // Why list: the control loop commits missing objects before scanning for late copies.
    return {
      ...store,
      list: () => Effect.tap(store.list(), () => Effect.sync(listed.resolve)),
    }
  })
  await withLocalApi(up, { ...quiet, signal }, async (boot) => {
    if (boot.status !== 'ready') throw new Error('Unexpected hold')
    await listed.promise
    const deleted = await Effect.runPromise(
      Effect.provide(deletedTranscripts([address]), boot.services),
    )
    expect(deleted).toEqual([address])
  })
  const late = join(root, `${address.run}.1.gz`)
  const unknown = join(root, `${address.run}.2147483648.gz`)
  await writeFile(late, 'late')
  await writeFile(unknown, 'outside the database attempt range')
  objects.mockImplementationOnce((root) => {
    const store = local(root)
    return {
      ...store,
      delete: (row) =>
        Effect.tap(store.delete(row), () =>
          Effect.sync(() => {
            if (row.run === address.run && row.attempt === address.attempt)
              removed.resolve()
          }),
        ),
    }
  })
  await withLocalApi(up, { ...quiet, signal }, async () => {
    await removed.promise
    await expect(stat(late)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(unknown, 'utf8')).toBe(
      'outside the database attempt range',
    )
    expect(await readFile(wanted, 'utf8')).toBe('keep')
  })
})

restart.for(['held', 'cancelled', 'termination', 'cleanup'] as const)(
  'preserves a %s attempt across two local restarts',
  async (state, { deployment: data }) => {
    const port = await reservePort()
    const up = start(data.path, port)
    const { api, task, run, attempt, other } = await withLocalApi(
      up,
      quiet,
      async (boot) => {
        if (boot.status !== 'ready') throw new Error('Unexpected hold')
        const api = apiClient(
          port,
          await readFile(join(data.path, 'token'), 'utf8'),
        )
        return Effect.runPromise(
          Effect.gen(function* () {
            const files = yield* fixtureFiles
            yield* api.apply({ files })
            yield* api.createTask({
              project: 'issue-to-pr',
              title: 'Plan',
              creationRef: 'a1234567-1234-4321-8123-123456789abc',
            })
            const { task, run, attempt } = yield* claimed
            if (state === 'held')
              yield* call({ run, attempt }, 'ask', {
                questions: [{ text: 'Port?' }],
              })
            if (state === 'cancelled') yield* api.cancel(task)
            if (state === 'termination' || state === 'cleanup')
              yield* giveBack({ run, attempt, activeMs: 1, pending: state })
            yield* api.apply({ files: named(files, 'other') })
            const other = yield* api.createTask({
              project: 'other',
              title: 'Wait',
              creationRef: 'b1234567-1234-4321-8123-123456789abc',
            })
            return { api, task, run, attempt, other: other.id }
          }).pipe(Effect.provide(boot.services)),
        )
      },
    )
    const workspace = join(data.path, 'workspaces', `${run}-${attempt}`)
    const unrelated = join(data.path, 'workspaces', 'other')
    const transcript = join(data.path, 'transcripts', `${run}.${attempt}.gz`)
    const files = join(data.path, 'blobs', task)
    await mkdir(files, { recursive: true })
    const temporary = join(files, 'a1234567-1234-4321-8123-123456789abc')
    const published = join(
      files,
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    await writeFile(temporary, 'abc', { mode: 0o600 })
    await link(temporary, published)
    const original = await stat(temporary, { bigint: true })
    await mkdir(workspace, { recursive: true })
    await mkdir(unrelated)
    await mkdir(join(data.path, 'transcripts'), { recursive: true })
    await writeFile(join(workspace, '.nigel-sandbox'), '')
    const executable = join(workspace, 'build')
    const alias = join(workspace, 'current')
    await writeFile(executable, 'build script')
    await chmod(executable, 0o751)
    await chmod(workspace, 0o750)
    await symlink('build', alias)
    await writeFile(join(unrelated, 'keep'), 'unrelated')
    await writeFile(transcript, 'evidence')
    for (let restart = 1; restart <= 2; restart++) {
      await withLocalApi(up, quiet, async (boot) => {
        expect((await stat(workspace)).mode & 0o777).toBe(0o750)
        expect((await stat(executable)).mode & 0o777).toBe(0o751)
        expect(await readlink(alias)).toBe('build')
        expect(await readFile(executable, 'utf8')).toBe('build script')
        expect(await readFile(join(workspace, '.nigel-sandbox'), 'utf8')).toBe(
          '',
        )
        expect(await readFile(join(unrelated, 'keep'), 'utf8')).toBe(
          'unrelated',
        )
        expect(await readFile(transcript, 'utf8')).toBe('evidence')
        for (const file of [temporary, published]) {
          expect(await readFile(file, 'utf8')).toBe('abc')
          expect(await stat(file, { bigint: true })).toMatchObject({
            dev: original.dev,
            ino: original.ino,
            nlink: 2n,
          })
        }
        expect(boot.status).toBe(
          state === 'cleanup' ? 'ready' : 'recovery_required',
        )
        expect(boot.executions).toMatchObject([
          {
            task,
            run,
            attempt,
            held: false,
            terminationPending: state !== 'cleanup',
            cleanupPending: state !== 'termination',
          },
        ])
        expect(
          (await Effect.runPromise(api.task(other))).queuedRun,
        ).not.toBeNull()
        if (boot.status === 'ready') {
          if (restart === 2)
            expect(
              (await Effect.runPromise(Effect.provide(claimed, boot.services)))
                .attempt,
            ).toBe(2)
        } else {
          expect(boot).not.toHaveProperty('services')
          const recovery = await Effect.runPromise(api.recovery(task))
          const inspection = recovery.executions[0]?.inspection
          expect(inspection).toMatchObject({
            evidence: 'unknown',
            outcome: 'needs_person',
          })
          if (state === 'held' && restart === 2 && inspection) {
            await Effect.runPromise(api.cancel(other))
            await Effect.runPromise(
              api.acceptRisk(task, {
                inspection: inspection.cursor,
                note: 'Checked the machine.',
              }),
            )
          }
        }
        if (state === 'held' && restart === 1) {
          const answer = await Effect.runPromise(
            api.answer(task, 1, { text: 'Use 8080' }),
          )
          expect((await Effect.runPromise(api.task(task))).head).toEqual(
            answer.head,
          )
        }
      })
    }
    if (state === 'held') {
      await withLocalApi(up, quiet, async (boot) => {
        if (boot.status !== 'ready') throw new Error('Unexpected hold')
        expect(
          await Effect.runPromise(Effect.provide(claimed, boot.services)),
        ).toMatchObject({ run, attempt: 2 })
        expect(await readFile(executable, 'utf8')).toBe('build script')
      })
    }
  },
)

it('keeps PostgreSQL off the requested API port on first start and restart', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await reservePort()
  const up = start(data.path, port)
  const listen = Server.prototype.listen
  for (const _ of ['first', 'restart']) {
    let forced = false
    using _probe = vi
      .spyOn(Server.prototype, 'listen')
      .mockImplementation(function (this: Server, ...args: unknown[]) {
        if (!forced && args[0] === 0 && args[1] === '127.0.0.1') {
          forced = true
          args[0] = port
        }
        return Reflect.apply(listen, this, args)
      })
    const database = await withLocalApi(up, quiet, async () => {
      expect(forced).toBe(true)
      const token = await readFile(join(data.path, 'token'), 'utf8')
      expect(await Effect.runPromise(apiClient(port, token).health)).toEqual({
        ok: true,
      })
      const pid = await readFile(
        join(data.path, 'pg', 'postmaster.pid'),
        'utf8',
      )
      const database = Number(pid.split('\n')[3])
      expect(database).toBeGreaterThan(0)
      expect(database).not.toBe(port)
      return database
    })
    expect(await freePort(port)).toBe(port)
    expect(await freePort(database)).toBe(database)
  }
})

restart(
  'refuses an occupied port and immediately starts a separate deployment on another port',
  async ({ deployment }) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
    const a = deployment.path
    const b = home.path
    const port = await reservePort()
    await withLocalApi(start(a, port), quiet, async () => {
      const ready = vi.fn(async () => {})
      await expect(withLocalApi(start(b, port), quiet, ready)).rejects.toThrow(
        /--port.*NIGEL_URL/,
      )
      expect(ready).not.toHaveBeenCalled()
      const other = await reservePort()
      await withLocalApi(start(b, other), quiet, async () => {
        const first = await readFile(join(a, 'token'), 'utf8')
        const second = await readFile(join(b, 'token'), 'utf8')
        await Effect.runPromise(apiClient(port, first).health)
        await Effect.runPromise(apiClient(other, second).health)
        expect(
          await Effect.runPromise(Effect.flip(apiClient(other, first).health)),
        ).toMatchObject({ status: 401 })
      })
    })
  },
)

it('refuses writes during partial startup, preserves both faults and releases the port and folder', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await reservePort()
  const up = start(data.path, port)
  const listen = server.listenForApi
  let status: number | undefined
  const sent = vi.fn()
  let uploadStatus: number | undefined
  const write = vi.fn()
  using _fail = vi
    .spyOn(server, 'listenForApi')
    .mockImplementationOnce((token, app, options) =>
      Effect.gen(function* () {
        yield* listen(
          token,
          {
            ...app,
            transaction: (body) => {
              write()
              return app.transaction(body)
            },
          },
          options,
        )
        yield* Effect.addFinalizer(() =>
          Effect.die(new Error('private cleanup detail')),
        )
        const files = yield* fixtureFiles
        const reply = yield* Effect.result(
          apiClient(port, token).apply({ files }),
        )
        if (reply._tag === 'Failure' && reply.failure._tag === 'ApiError')
          status = reply.failure.status
        const upload = yield* Effect.result(
          apiClient(port, token).createTask(
            {
              project: 'issue-to-pr',
              title: 'Plan',
              files: [{ path: 'clip', size: 1, bytes: [Buffer.of(255)] }],
            },
            sent,
          ),
        )
        if (upload._tag === 'Failure' && upload.failure._tag === 'ApiError')
          uploadStatus = upload.failure.status
        return yield* new server.ApiListenerError({
          message: 'Cannot start the local API.',
          cause: new Error('private detail'),
        })
      }),
    )
  const ready = vi.fn(async () => {})
  await expect(withLocalApi(up, quiet, ready)).rejects.toMatchObject({
    message: 'Cannot start the local API. Cleanup also failed.',
    errors: [expect.any(server.ApiListenerError), expect.any(Error)],
  })
  expect(ready).not.toHaveBeenCalled()
  expect(status).toBe(503)
  expect(uploadStatus).toBe(503)
  expect(sent).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  await expect(stat(join(data.path, 'blobs'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await expect(
    stat(join(data.path, 'pg', 'postmaster.pid')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await withLocalApi(up, quiet, async () => {
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    const files = await Effect.runPromise(fixtureFiles)
    expect((await Effect.runPromise(api.apply({ files }))).created).toBe(true)
  })
})
