import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { fileActions } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { localContent, localSecrets } from '../../src/local/secrets.ts'
import { Admission } from '../../src/runs/admission.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { runnerTicks } from '../helpers/clock.ts'
import { eventsOf, newTask, queuedRun, withProcess } from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const folder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-secrets-'))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
)

it.effect(
  'streamed creation overlapping apply masks the new fallback in text and refuses it in bytes',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles(files)
        const token = 'local-control'
        const content = yield* localContent(
          yield* folder,
          { NEW_KEY: 'frésh-value' },
          token,
          app,
        )
        const checked = yield* Deferred.make<void>()
        const creating = yield* Deferred.make<void>()
        const applied = yield* Deferred.make<void>()
        const api = apiClient(
          yield* listenForApi(token, app, {
            actions: yield* fileActions,
            blobs: memoryBlobs(),
            writes: {
              user: alice,
              clock: yield* TransactionClock,
              admission: yield* Admission,
              content: ContentCheck.of({
                check: Effect.fnUntraced(function* (input, keep) {
                  if (input.files) {
                    const result = yield* content.check(input, keep)
                    yield* Deferred.succeed(checked, undefined)
                    yield* Deferred.await(creating)
                    return result
                  }
                  const checking = yield* Effect.forkChild(
                    content.check(input, keep),
                    { startImmediately: true },
                  )
                  yield* Deferred.succeed(creating, undefined)
                  const result = yield* Fiber.join(checking)
                  yield* Deferred.await(applied)
                  return result
                }),
              }),
            },
          }),
          token,
        )
        const applying = yield* Effect.forkChild(
          api.apply({
            files: {
              ...files,
              'environments/docker-node.yaml':
                'sandbox: docker\nsecrets: [NEW_KEY]',
            },
          }),
        )
        yield* Deferred.await(checked)
        const upload = (path: string, bytes: Buffer, start?: string) =>
          api.createTask({
            project,
            title: 'frésh-value',
            start,
            files: [{ path, size: bytes.length, bytes: [bytes] }],
          })
        const task = yield* Effect.forkChild(upload('clip', Buffer.of(255)))
        yield* Fiber.join(applying)
        yield* Deferred.succeed(applied, undefined)
        const created = yield* Fiber.join(task)
        assert.notInclude(
          JSON.stringify(yield* eventsOf(created.id)),
          'frésh-value',
        )
        assert.deepEqual(created.masking, { replacements: 1 })
        for (const attempt of [
          upload('frésh-value', Buffer.of(255)),
          upload(
            'clip',
            Buffer.concat([Buffer.of(255), Buffer.from('frésh-value')]),
          ),
        ]) {
          const refusal = yield* Effect.flip(attempt)
          assert.isTrue(
            refusal._tag === 'ApiError' &&
              refusal.error.code === 'secret_in_input' &&
              refusal.error.field === 'files',
          )
        }
        const rollback = yield* Effect.flip(
          upload('clip', Buffer.of(255), 'missing'),
        )
        assert.isTrue(
          rollback._tag === 'ApiError' && rollback.error.field === 'start',
        )
        yield* api.apply({ files })
        const next = yield* api.createTask({ project, title: 'frésh-value' })
        assert.equal(next.number, 2)
        assert.deepEqual(next.masking, { replacements: 1 })
      }),
    ),
)

it.effect(
  'local writes mask fresh values or fail before taking a task number',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const data = yield* folder
        const dir = join(data, 'secrets')
        const file = join(dir, 'GITHUB_TOKEN')
        const token = 'synthetic-bearer'
        const environment = {
          GITHUB_TOKEN: 'shadowed-value',
          ANTHROPIC_API_KEY: 'auth-value',
          OTHER: 'unrelated-value',
        }
        const content = yield* localContent(data, environment, token, app)
        const api = apiClient(
          yield* listenForApi(token, app, {
            writes: {
              content,
              user: alice,
              clock: yield* TransactionClock,
              admission: yield* Admission,
            },
          }),
          token,
        )
        const files = yield* fixtureFiles
        const rejected = yield* Effect.flip(
          api.apply({
            files: { ...files, 'skills/docs/example.md': 'auth-value' },
          }),
        )
        assert.isTrue(
          rejected._tag === 'ApiError' &&
            rejected.error.code === 'secret_in_input',
        )
        const { project } = yield* api.apply({ files })
        yield* Effect.promise(async () => {
          await mkdir(dir, { mode: 0o700 })
          await writeFile(file, 'stored-value', { mode: 0o600 })
          await writeFile(join(dir, 'EXTRA'), 'extra-value', { mode: 0o600 })
          await writeFile(join(dir, '.DS_Store'), 'binary\0metadata', {
            mode: 0o600,
          })
          await writeFile(join(dir, '.gitkeep'), '', { mode: 0o600 })
        })
        const create = api.createTask({
          project,
          title: `${token} stored-value auth-value`,
          body: 'shadowed-value unrelated-value extra-value',
        })
        const first = yield* create
        assert.deepEqual(first.masking, { replacements: 4 })
        const events = JSON.stringify(yield* eventsOf(first.id))
        assert.include(events, 'shadowed-value unrelated-value ***')
        assert.notInclude(events, 'auth-value')
        yield* Effect.promise(() => writeFile(file, 'invalid\0value'))
        const refused = yield* Effect.flip(create)
        assert.isTrue(
          refused._tag === 'ApiError' &&
            refused.status === 503 &&
            refused.error.code === 'masking_unavailable',
        )
        assert.deepEqual(yield* api.health, { ok: true })
        assert.isNotEmpty(yield* Stream.runCollect(api.history(first.id)))
        yield* Effect.promise(() => rm(file))
        const second = yield* api.createTask({
          project,
          title: 'shadowed-value stored-value',
        })
        assert.equal(second.number, 2)
        assert.include(
          JSON.stringify(yield* eventsOf(second.id)),
          '*** stored-value',
        )
      }),
    ),
)

it.effect('only an exact file name shadows the same environment name', () =>
  Effect.gen(function* () {
    const data = yield* folder
    const dir = join(data, 'secrets')
    yield* Effect.promise(async () => {
      await mkdir(dir, { mode: 0o700 })
      await writeFile(join(dir, 'Access'), 'stored-value', { mode: 0o600 })
    })
    const { get } = localSecrets(data, { ACCESS: 'fallback-value' })
    assert.equal(yield* get('ACCESS'), 'fallback-value')
    assert.isUndefined(yield* get('access'))
    assert.equal(yield* get('Access'), 'stored-value')
  }),
)

it.effect('refuses invalid names and links without trying a fallback', () =>
  Effect.gen(function* () {
    const data = yield* folder
    const dir = join(data, 'secrets')
    const { get } = localSecrets(data, { KEY: 'fallback' })
    for (const name of ['', '../token', 'a/b', 'A=B', 'a\0b', '9KEY'])
      assert.equal(yield* Effect.flip(get(name)), 'invalid')
    assert.isUndefined(yield* get('constructor'))
    const outside = join(data, 'token')
    yield* Effect.promise(async () => {
      await writeFile(outside, 'private-value', { mode: 0o600 })
      await symlink(data, dir)
    })
    assert.equal(yield* Effect.flip(get('KEY')), 'unreadable')
    yield* Effect.promise(async () => {
      await rm(dir)
      await mkdir(dir, { mode: 0o700 })
      await symlink(outside, join(dir, 'KEY'))
      await link(outside, join(dir, 'HARD'))
    })
    for (const name of ['KEY', 'HARD'])
      assert.equal(yield* Effect.flip(get(name)), 'unreadable')
  }),
)

it.effect(
  'a bad stored value stops only its own work before sandbox creation',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const data = yield* folder
        const dir = join(data, 'secrets')
        yield* Effect.promise(async () => {
          await mkdir(dir, { mode: 0o700 })
          await writeFile(join(dir, 'GITHUB_TOKEN'), 'private\0value', {
            mode: 0o600,
          })
        })
        const { project } = yield* applyFiles(
          withProcess(
            yield* fixtureFiles,
            `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Plan.
`,
          ),
        )
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const secrets = localSecrets(data, {
          GITHUB_TOKEN: 'fallback',
          ANTHROPIC_API_KEY: 'other-value',
        })
        const { provide, tick } = yield* runnerTicks
        const { sandboxes } = yield* runWithFakes([], { secrets }).pipe(provide)
        const task = yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
        )
        assert.equal(task.runs[run]?.reason, 'secret_missing')
        assert.deepEqual(
          (yield* eventsOf(id)).find((e) => e.type === 'harness.notice')
            ?.payload,
          { text: 'Cannot read secret: GITHUB_TOKEN' },
        )
        assert.isEmpty(sandboxes)
        const other = yield* applyFiles({
          ...named(
            withProcess(
              yield* fixtureFiles,
              `process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
`,
            ),
            'other',
          ),
          'environments/docker-node.yaml': 'sandbox: docker',
        })
        const next = yield* createTask(newTask(other.project))
        const action = yield* queuedRun(next.id)
        yield* tick
        yield* awaitTask(
          next.id,
          (t) => t.runs[action]?.attempt === 1 && t.runs[action]?.over === true,
        )
        assert.lengthOf(sandboxes, 1)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 1)
        assert.equal(sandboxes[0]?.commands[0]?.command[2], 'check')
      }),
    ),
)

it.effect('setup and action share one lookup until the next attempt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const data = yield* folder
      const dir = join(data, 'secrets')
      const file = join(dir, 'ACCESS')
      const { project } = yield* applyFiles({
        ...withProcess(
          yield* fixtureFiles,
          `process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
      secrets: [ACCESS]
`,
        ),
        'environments/docker-node.yaml': `sandbox: docker
secrets: [ACCESS]
setup: [prepare]`,
      })
      let reads = 0
      const environment = {
        get ACCESS() {
          reads++
          return 'from-startup'
        },
        OTHER: 'unrelated',
      }
      const { provide, tick } = yield* runnerTicks
      const { sandboxes } = yield* runWithFakes([], {
        secrets: localSecrets(data, environment),
        provider: (fake) => ({
          ...fake,
          create: (spec) =>
            Effect.andThen(
              Effect.promise(async () => {
                await mkdir(dir, { recursive: true, mode: 0o700 })
                await writeFile(file, `replacement-${sandboxes.length}`, {
                  mode: 0o600,
                })
              }),
              fake.create(spec),
            ),
        }),
      }).pipe(provide)
      for (const value of ['from-startup', 'replacement-0', 'replacement-1']) {
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        yield* tick
        yield* awaitTask(
          id,
          (task) =>
            task.runs[run]?.attempt === 1 && task.runs[run]?.over === true,
        )
        const commands = sandboxes.at(-1)?.commands
        assert.deepEqual(
          commands?.map((c) => c.env.ACCESS),
          [value, value],
        )
        assert.isUndefined(commands?.[1]?.env.OTHER)
      }
      assert.equal(reads, 1)
    }),
  ),
)
