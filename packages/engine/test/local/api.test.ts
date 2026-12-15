import {
  chmod,
  link,
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { apiClient } from '../../src/api/client.ts'
import * as server from '../../src/api/server.ts'
import { parseUp } from '../../src/cli/commands.ts'
import { withLocalApi } from '../../src/local/api.ts'
import { freePort } from '../../src/local/postgres.ts'
import { fixtureFiles } from '../helpers/snapshots.ts'

const quiet = { stdout: () => {}, stderr: () => {} }

it('serves authenticated inspection on the default port with one private token across starts', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const up = parseUp(['up', '--data', data.path, '--trusted-local'])
  const file = join(data.path, 'token')
  const token = await withLocalApi(up, quiet, async () => {
    const value = await readFile(file, 'utf8')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(value).toMatch(/^[a-f0-9]{64}$/)
    expect(await Effect.runPromise(apiClient(4646, value).health)).toEqual({
      ok: true,
    })
    return value
  })
  await withLocalApi(up, quiet, async () => {
    expect(await Effect.runPromise(apiClient(4646, token).listTasks())).toEqual(
      { tasks: [] },
    )
  })
  const retry = () => withLocalApi(up, quiet, async () => {})
  await chmod(file, 0)
  await expect(retry()).rejects.toThrow(/token/)
  await chmod(file, 0o600)
  await writeFile(file, 'z'.repeat(64))
  await expect(retry()).rejects.toThrow(/Malformed.*token/)
  await unlink(file)
  await expect(retry()).rejects.toThrow(/Missing token/)
}, 20000)

const start = (data: string, port: number) =>
  parseUp(['up', '--data', data, '--port', String(port), '--trusted-local'])

it('authenticates reads, streams and downloads and queues work as the OS user without dispatch', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await freePort()
  const up = start(data.path, port)
  const id = await withLocalApi(up, quiet, async (people) => {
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
  await withLocalApi(up, quiet, async () => {
    const api = apiClient(
      port,
      await readFile(join(data.path, 'token'), 'utf8'),
    )
    expect((await Effect.runPromise(api.task(id))).queuedRun).not.toBeNull()
    expect(await readdir(dir)).toEqual([retained])
    expect((await stat(join(dir, retained))).nlink).toBe(1)
    expect(await readFile(join(dir, retained))).toEqual(Buffer.of(0, 255, 13))
  })
}, 20000)

it('refuses an occupied port and immediately starts a separate deployment on another port', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const a = join(home.path, 'a')
  const b = join(home.path, 'b')
  const port = await freePort()
  await withLocalApi(start(a, port), quiet, async () => {
    await expect(
      withLocalApi(start(b, port), quiet, async () => {}),
    ).rejects.toThrow(/--port.*NIGEL_URL/)
    const other = await freePort()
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
}, 30000)

it('refuses writes during partial startup, preserves both faults and releases the port and folder', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'nigel-api-'))
  const port = await freePort()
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
  expect(await readdir(join(data.path, 'blobs'))).toEqual([])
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
}, 20000)
