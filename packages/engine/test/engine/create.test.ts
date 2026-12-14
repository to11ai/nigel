import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { createTask, type NewTask } from '../../src/engine/create.ts'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { Database } from '../../src/store/database.ts'
import { decodeId } from '../../src/store/ids.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, eventsOf, typesOf } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const task = (project: string, more: Partial<NewTask> = {}): NewTask => ({
  project,
  title: 'Add a health check',
  body: 'GET /health answers 200.',
  labels: ['agent'],
  writer: 'person',
  actor: alice,
  ...more,
})

describe('creating a task', () => {
  it.effect(
    'counts the generated start and snapshot in the canonical creation payload',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          // The canonical form writes each control character as six bytes.
          const body = '\u0001'.repeat(256 * 1024)
          const labels = Array<string>(100).fill('\u0001'.repeat(256))
          const empty = JSON.stringify({
            title: '',
            body,
            labels,
            needs: [`tsk_${'0'.repeat(26)}`],
            number: 2,
            definition: { version: 1, digest: '0'.repeat(64) },
            start: '',
          })
          const start = 's'.repeat(2 * 1024 * 1024 - empty.length - 1)
          const { project } = yield* applyProcess(`process:
  start: ${start}
  stages:
    plan:
      run: npm test
      environment: docker-node
    ? ${start}
    : run: npm test
      environment: docker-node
`)
          // Keep the task blocked so the long stage name never enters an entry index.
          const first = yield* createTask(task(project, { start: 'plan' }))
          const needs = ['issue-to-pr#1']
          const creationRef = '12345678-1234-4321-8123-123456789abc'
          const error = yield* Effect.flip(
            createTask(
              task(project, { title: 'é', body, labels, needs, creationRef }),
            ),
          )
          assert.instanceOf(error, TaskRefusedError)
          assert.strictEqual(error.input, 'payload')
          assert.deepStrictEqual(yield* app.query('select id from tasks'), [
            { id: first.id },
          ])
          assert.isEmpty(
            yield* app.query('select cursor from events where task <> $1', [
              first.id,
            ]),
          )
          const made = yield* createTask(
            task(project, { title: 'x', body, labels, needs, creationRef }),
          )
          assert.isFalse(made.replayed)
          assert.strictEqual(made.number, 2)
        }),
      ),
  )

  it.effect('counts needs before resolving or dropping duplicates', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const first = yield* createTask(task(project))
        const needs = Array<string>(100).fill(first.id)
        for (const extra of ['missing', first.id]) {
          const error = yield* Effect.flip(
            createTask(task(project, { needs: [extra, ...needs] })),
          )
          assert.instanceOf(error, TaskRefusedError)
          assert.strictEqual(error.input, 'needs')
          assert.include(error.message, '100')
        }
        const made = yield* createTask(task(project, { needs }))
        assert.strictEqual(made.number, 2)
        const [created] = yield* eventsOf(made.id)
        assert.deepInclude(created?.payload as object, { needs: [first.id] })
      }),
    ),
  )

  it.effect('counts UTF-8 bytes and labels before writing anything', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const title = 'é'.repeat(512)
        const body = '😀'.repeat(65_536)
        const label = 'é'.repeat(128)
        const labels = Array<string>(100).fill(label)
        for (const [input, value] of [
          ['title', `${title}x`],
          ['body', `${body}x`],
          ['labels', [...labels, 'x']],
          ['labels', ['ok', `${label}x`]],
        ] as const) {
          const error = yield* Effect.flip(
            createTask(task(project, { [input]: value })),
          )
          assert.instanceOf(error, TaskRefusedError)
          assert.strictEqual(error.input, input)
        }
        assert.isEmpty(yield* app.query('select id from tasks'))
        assert.isEmpty(yield* app.query('select cursor from events'))
        const made = yield* createTask(task(project, { title, body, labels }))
        assert.strictEqual(made.number, 1)
      }),
    ),
  )

  it.effect(
    'gives it an id and the next number, enters its start and queues a run',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project, version } = yield* applyProcess(chain)
          const first = yield* createTask(task(project))
          const second = yield* createTask(task('issue-to-pr'))
          assert.strictEqual(decodeId(first.id)?.kind, 'tsk')
          assert.strictEqual(first.number, 1)
          assert.strictEqual(second.number, 2)
          assert.notStrictEqual(first.id, second.id)

          const events = yield* eventsOf(first.id)
          assert.deepStrictEqual(
            events.map(({ type }) => type),
            ['task.created', 'stage.entered', 'run.queued'],
          )
          const [created, entered, queued] = events
          assert.deepInclude(created?.payload as object, {
            title: 'Add a health check',
            body: 'GET /health answers 200.',
            labels: ['agent'],
            needs: [],
            number: 1,
            start: 'plan',
          })
          assert.strictEqual(
            (
              created?.payload as
                | { definition: { version: number } }
                | undefined
            )?.definition.version,
            version,
          )
          assert.deepStrictEqual(entered?.payload, { stage: 'plan', entry: 1 })
          assert.deepStrictEqual(queued?.payload, {
            stage: 'plan',
            entry: 1,
            kind: 'agent',
          })

          const [thread] = [yield* readThread(app, first.id)]
          const runId = thread[2]?.run
          assert.strictEqual(decodeId(runId ?? '')?.kind, 'run')
          const [run] = yield* app.query(
            'select task, stage, entry, kind, key, state from runs where id = $1',
            [runId],
          )
          assert.deepInclude(run as object, {
            task: first.id,
            stage: 'plan',
            entry: 1,
            kind: 'agent',
            state: 'queued',
          })
          assert.match(String(run?.key), /^[0-9a-f]{64}$/u)
          const [row] = yield* app.query(
            'select labels, state, stage from tasks where id = $1',
            [first.id],
          )
          assert.deepStrictEqual(row, {
            labels: ['agent'],
            state: 'open',
            stage: 'plan',
          })
        }),
      ),
  )

  // Why: a name of a stage can be the name of a member of every object.
  it.effect('enters a start that is named constructor', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          chain.replaceAll('triage', 'constructor'),
        )
        const { id } = yield* createTask(
          task(project, { start: 'constructor' }),
        )
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(events[1]?.payload, {
          stage: 'constructor',
          entry: 1,
        })
      }),
    ),
  )

  it.effect('gives two entries two keys', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        yield* createTask(task(project))
        yield* createTask(task(project))
        const keys = yield* app.query('select distinct key from entries')
        assert.strictEqual(keys.length, 2)
      }),
    ),
  )

  it.effect(
    'takes the number under the lock of the project, also for two at once',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const fibers = yield* Effect.forEach([1, 2, 3], () =>
            Effect.forkChild(createTask(task(project))),
          )
          const made = yield* Effect.forEach(fibers, Fiber.join)
          assert.deepStrictEqual(
            made.map(({ number }) => number).sort(),
            [1, 2, 3],
          )
        }),
      ),
  )

  it.effect('gives two different ids in two fresh databases', () =>
    Effect.gen(function* () {
      const one = yield* withStore(() =>
        Effect.flatMap(applyProcess(chain), ({ project }) =>
          createTask(task(project)),
        ),
      )
      const two = yield* withStore(() =>
        Effect.flatMap(applyProcess(chain), ({ project }) =>
          createTask(task(project)),
        ),
      )
      assert.strictEqual(one.number, two.number)
      assert.notStrictEqual(one.id, two.id)
    }),
  )

  it.effect.each([
    ['person', 'person'],
    ['agent', 'agent'],
    ['unknown', 'external'],
  ] as const)('gives the text of a writer %s the level %s', ([writer, trust]) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(task(project, { writer }))
        const [created, entered] = yield* readThread(app, id)
        assert.strictEqual(created?.trust, trust)
        assert.strictEqual(entered?.trust, 'external')
      }),
    ),
  )

  it.effect('starts at the start that the caller names', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(task(project, { start: 'triage' }))
        const events = yield* eventsOf(id)
        assert.strictEqual(
          (events[0]?.payload as { start: string } | undefined)?.start,
          'triage',
        )
        assert.deepStrictEqual(events[2]?.payload, {
          stage: 'triage',
          entry: 1,
          kind: 'action',
        })
        const [run] = yield* app.query(
          'select kind from runs where task = $1',
          [id],
        )
        assert.strictEqual(run?.kind, 'action')
      }),
    ),
  )

  it.effect.each(['implement', 'nope'])(
    'refuses the start %s, which is no start, with the starts that exist, and writes nothing',
    (start) =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const error = yield* Effect.flip(createTask(task(project, { start })))
          assert.instanceOf(error, TaskRefusedError)
          assert.strictEqual(error.input, 'start')
          assert.include(error.message, '"plan"')
          assert.include(error.message, '"triage"')
          const rows = yield* app.query(
            'select id from tasks where project = $1',
            [project],
          )
          assert.strictEqual(rows.length, 0)
          const [counter] = yield* app.query(
            'select last_number from projects where id = $1',
            [project],
          )
          assert.strictEqual(counter?.last_number, 0)
        }),
      ),
  )

  it.effect('refuses a project without a snapshot', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* owner.query(
          `insert into projects (id, name) values ('prj_01m8xj3jm0ebsacsd61g9d528s', 'web')`,
        )
        const error = yield* Effect.flip(createTask(task('web')))
        assert.instanceOf(error, TaskRefusedError)
        assert.strictEqual(error.input, 'project')
      }),
    ),
  )

  it.effect('fails with NotFoundError for a project that is not there', () =>
    withStore(() =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(createTask(task('nope')))
        assert.strictEqual(error._tag, 'NotFoundError')
      }),
    ),
  )

  it.effect(
    'keeps the snapshot that was active, also after a second apply',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const before = yield* createTask(task(project))
          const files = yield* fixtureFiles
          yield* applyFiles(files)
          const after = yield* createTask(task(project))
          const versionOf = (id: string) =>
            Effect.map(
              eventsOf(id),
              (events) =>
                (
                  events[0]?.payload as
                    | { definition: { version: number } }
                    | undefined
                )?.definition.version,
            )
          assert.strictEqual(yield* versionOf(before.id), 1)
          assert.strictEqual(yield* versionOf(after.id), 2)
          // The task of the first snapshot still stands at a stage of its own
          // process.
          assert.deepStrictEqual(yield* typesOf(before.id), [
            'task.created',
            'stage.entered',
            'run.queued',
          ])
          const db = yield* Database
          const [row] = yield* db.query(
            'select definition_version from tasks where id = $1',
            [before.id],
          )
          assert.strictEqual(row?.definition_version, 1)
        }),
      ),
  )
})
