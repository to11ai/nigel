import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import { Database, DatabaseError } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import { newId } from '../../src/store/ids.ts'
import { readThread } from '../../src/store/thread.ts'
import type { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { type TestDatabaseService, testDatabase } from '../helpers/database.ts'
import {
  applyFiles,
  fixtureFiles,
  insertStartedTask,
} from '../helpers/snapshots.ts'
import { insertRun } from '../helpers/store.ts'

const engine: Actor = { kind: 'engine', id: 'engine' }
const planner: Actor = { kind: 'agent', id: 'planner' }

const day = 86_400_000

/**
 * The files of the fixture with another `retention`: a time such as `1d`, or
 * no key at all for a project without retention.
 */
const withRetention = (files: DefinitionFiles, stream: string | undefined) => ({
  ...files,
  'project.yaml': (files['project.yaml'] ?? '').replace(
    /^retention: .*\n/mu,
    stream === undefined ? '' : `retention: { stream: ${stream} }\n`,
  ),
})

/**
 * Runs `test` on a fresh database with the time of the test. The store works
 * with the role of the control plane, and changes by hand go through `owner`.
 */
const withDatabase = <A, E>(
  test: (
    database: TestDatabaseService,
  ) => Effect.Effect<A, E, Database | TransactionClock>,
) =>
  Effect.gen(function* () {
    const database = yield* testDatabase
    return yield* test(database).pipe(
      Effect.provideService(Database, database.app),
      Effect.provide(testTransactionClock),
    )
  })

/** Applies the fixture with the time of retention that `stream` gives. */
const applyProject = (stream: string | undefined = '90d', name?: string) =>
  Effect.gen(function* () {
    const files = withRetention(yield* fixtureFiles, stream)
    const reply = yield* applyFiles(
      name === undefined
        ? files
        : {
            ...files,
            'project.yaml': (files['project.yaml'] ?? '').replace(
              /^name: .*$/mu,
              `name: ${name}`,
            ),
          },
    )
    return reply.project
  })

/**
 * A task of the project with one attempt of one run that wrote `messages`,
 * and the events of the thread that the test needs.
 */
const taskWithOutput = (
  database: TestDatabaseService,
  project: string,
  options: { readonly number?: number; readonly messages?: number } = {},
) =>
  Effect.gen(function* () {
    const { task } = yield* insertStartedTask(
      database,
      project,
      options.number ?? 1,
    )
    const run = yield* newId('run', yield* DateTime.now)
    yield* insertRun(database.owner, { id: run, task })
    const started = yield* withTask(task, ({ append }) =>
      append({
        type: 'run.started',
        payload: {},
        actor: engine,
        run,
        attempt: 1,
      }),
    )
    const messages = []
    for (let index = 0; index < (options.messages ?? 2); index += 1) {
      messages.push(
        yield* withTask(task, ({ append }) =>
          append({
            type: 'agent.message',
            payload: { text: `message ${index}` },
            actor: planner,
            trust: 'agent',
            run,
            attempt: 1,
          }),
        ),
      )
    }
    const ended = yield* withTask(task, ({ append }) =>
      append({
        type: 'run.ended',
        payload: { state: 'succeeded' },
        actor: engine,
        run,
        attempt: 1,
      }),
    )
    return { task, run, started, messages, ended }
  })

/** Ends a task: `finished` or `cancelled`. */
const end = (task: string, state: 'finished' | 'cancelled' = 'finished') =>
  withTask(task, ({ append, save }) =>
    Effect.gen(function* () {
      yield* save({ state })
      return yield* append({
        type: state === 'finished' ? 'task.finished' : 'task.cancelled',
        payload: {},
        actor: engine,
      })
    }),
  )

/** Appends `retention.applied` by hand, as `applyRetention` would. */
const appendApplied = (task: string, stream_events: number) =>
  withTask(task, ({ append }) =>
    append({
      type: 'retention.applied',
      payload: { deleted: { stream_events, transcripts: 0 } },
      actor: engine,
    }),
  )

const deleteStreamEvents = (on: Database['Service'], task: string) =>
  on.query('select delete_stream_events($1) as deleted', [task])

describe('the function of the database that deletes the stream events of a task', () => {
  it.effect('refuses without a retention.applied event', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task } = yield* taskWithOutput(database, project)
        yield* end(task)
        const error = yield* Effect.flip(deleteStreamEvents(database.app, task))
        assert.instanceOf(error, DatabaseError)
        // P0001 is raise_exception: the function refused.
        assert.strictEqual(error.code, 'P0001')
        assert.lengthOf(
          yield* readThread(database.app, task, { class: 'stream' }),
          2,
        )
      }),
    ),
  )

  it.effect('refuses a task that has not ended', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task } = yield* taskWithOutput(database, project)
        yield* appendApplied(task, 2)
        const error = yield* Effect.flip(deleteStreamEvents(database.app, task))
        assert.instanceOf(error, DatabaseError)
        // P0001 is raise_exception: the function refused.
        assert.strictEqual(error.code, 'P0001')
        assert.lengthOf(
          yield* readThread(database.app, task, { class: 'stream' }),
          2,
        )
      }),
    ),
  )

  it.effect(
    'writes the time of the event into the task, deletes the stream events and their references, returns their number and refuses a second call',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(day)
          const applied = yield* appendApplied(task, 2)
          // A time that the clock of the database can not give: the event
          // has the time of the test, a day after 1970 began.
          yield* TestClock.adjust(day)
          assert.deepStrictEqual(
            yield* deleteStreamEvents(database.app, task),
            [{ deleted: 2 }],
          )
          const [row] = yield* database.owner.query(
            'select stream_deleted_at from tasks where id = $1',
            [task],
          )
          assert.strictEqual(
            (row?.stream_deleted_at as Date).toISOString(),
            applied.at,
          )
          assert.lengthOf(
            yield* readThread(database.app, task, { class: 'stream' }),
            0,
          )
          assert.deepStrictEqual(
            yield* database.owner.query(
              `select count(*)::int as n from event_contents r
                 join events e using (task, position)
                where r.task = $1 and e.class = 'stream'`,
              [task],
            ),
            [{ n: 0 }],
          )

          const error = yield* Effect.flip(
            deleteStreamEvents(database.app, task),
          )
          assert.instanceOf(error, DatabaseError)
          assert.strictEqual(error.code, 'P0001')
        // P0001 is raise_exception: the function refused.
        assert.strictEqual(error.code, 'P0001')
        }),
      ),
  )
})
