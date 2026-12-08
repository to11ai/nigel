import { assert, describe, it } from '@effect/vitest'
import { Cause, DateTime, Deferred, Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import { Database, DatabaseError } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import { sha256 } from '../../src/store/hash.ts'
import { newId } from '../../src/store/ids.ts'
import { applyRetention } from '../../src/store/retention.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { type TestDatabaseService, testDatabase } from '../helpers/database.ts'
import {
  applyFiles,
  fixtureFiles,
  insertStartedTask,
  named,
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

/**
 * Applies the fixture, which keeps output for 90 days. `stream` writes
 * another time, and `null` takes the key out. `name` names another project.
 */
const applyProject = (
  options: { readonly stream?: string | null; readonly name?: string } = {},
) =>
  Effect.gen(function* () {
    const fixture = yield* fixtureFiles
    const files =
      options.stream === undefined
        ? fixture
        : withRetention(fixture, options.stream ?? undefined)
    const reply = yield* applyFiles(
      options.name === undefined ? files : named(files, options.name),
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
        payload: { state: 'succeeded', active_ms: 0 },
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

// Waits until `sessions` sessions of this database wait for a lock.
const untilWaiting = (owner: Database['Service'], sessions: number) =>
  Effect.gen(function* () {
    for (;;) {
      const [row] = yield* owner.query(
        `select count(distinct l.pid)::int as n
           from pg_locks l join pg_stat_activity a using (pid)
          where not l.granted and a.datname = current_database()`,
      )
      if (Number(row?.n) >= sessions) return
      yield* Effect.yieldNow
    }
  })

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

  // Why in the database: the function is the one way to delete output, and
  // an open attempt has no end that says how much output there was. A
  // cancelled task can hold one, because task.cancelled ends no attempt.
  it.effect('refuses a task of which an attempt is open', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task, run } = yield* taskWithOutput(database, project)
        const second = { actor: engine, run, attempt: 2 } as const
        yield* withTask(task, ({ append }) =>
          append({ type: 'run.started', payload: {}, ...second }),
        )
        yield* withTask(task, ({ append }) =>
          append({
            type: 'agent.message',
            payload: { text: 'still at work' },
            ...second,
            actor: planner,
            trust: 'agent',
          }),
        )
        yield* end(task, 'cancelled')
        yield* appendApplied(task, 3)
        const error = yield* Effect.flip(deleteStreamEvents(database.app, task))
        assert.instanceOf(error, DatabaseError)
        // P0001 is raise_exception: the function refused.
        assert.strictEqual(error.code, 'P0001')
        assert.lengthOf(
          yield* readThread(database.app, task, { class: 'stream' }),
          3,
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
          assert.deepStrictEqual(
            yield* database.owner.query(
              'select stream_deleted_at from tasks where id = $1',
              [task],
            ),
            [{ stream_deleted_at: new Date(applied.at) }],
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

// The stream events of a task, as a client reads them.
const streamOf = (on: Database['Service'], task: string) =>
  readThread(on, task, { class: 'stream' })

const processOf = (on: Database['Service'], task: string) =>
  readThread(on, task, { class: 'process' })

describe('retention', () => {
  it.effect(
    'keeps the output until the time has passed: one second before nothing is deleted, and at the time it is',
    () =>
      withDatabase(({ app, ...database }) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput({ app, ...database }, project)
          yield* end(task)
          yield* TestClock.adjust(90 * day - 1_000)
          assert.strictEqual(yield* applyRetention(), 0)
          assert.lengthOf(yield* streamOf(app, task), 2)
          yield* TestClock.adjust(1_000)
          assert.strictEqual(yield* applyRetention(), 1)
          assert.lengthOf(yield* streamOf(app, task), 0)
        }),
      ),
  )

  it.effect(
    'deletes the stream events, keeps every process event as it was, and appends retention.applied with the two numbers and the actor of the engine',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project, {
            messages: 3,
          })
          yield* end(task)
          const before = yield* processOf(database.app, task)
          yield* TestClock.adjust(90 * day)
          assert.strictEqual(yield* applyRetention(), 1)
          assert.deepStrictEqual(yield* streamOf(database.app, task), [])
          const after = yield* processOf(database.app, task)
          assert.deepStrictEqual(after.slice(0, -1), before)
          const applied = after.at(-1)
          assert.strictEqual(applied?.type, 'retention.applied')
          assert.deepStrictEqual(applied?.payload, {
            deleted: { stream_events: 3, transcripts: 1 },
          })
          assert.deepStrictEqual(applied?.actor, engine)
          assert.strictEqual(
            applied?.at,
            DateTime.formatIso(DateTime.makeUnsafe(90 * day)),
          )
        }),
      ),
  )

  it.effect('gives up every stored transcript row of the task', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task, run } = yield* taskWithOutput(database, project)
        // A second attempt, and a third whose row was given up before.
        for (const attempt of [2, 3]) {
          yield* withTask(task, ({ append }) =>
            append({
              type: 'run.started',
              payload: {},
              actor: engine,
              run,
              attempt,
            }),
          )
          yield* withTask(task, ({ append }) =>
            append({
              type: 'run.ended',
              payload: { state: 'failed', active_ms: 0 },
              actor: engine,
              run,
              attempt,
            }),
          )
        }
        yield* database.owner.query(
          `update transcripts set state = 'unwanted' where attempt = 3`,
        )
        yield* end(task)
        yield* TestClock.adjust(90 * day)
        yield* applyRetention()
        assert.deepStrictEqual(
          yield* database.app.query(
            'select attempt, state from transcripts where task = $1 order by attempt',
            [task],
          ),
          [
            { attempt: 1, state: 'unwanted' },
            { attempt: 2, state: 'unwanted' },
            { attempt: 3, state: 'unwanted' },
          ],
        )
        const applied = (yield* processOf(database.app, task)).at(-1)
        assert.deepStrictEqual(applied?.payload, {
          deleted: { stream_events: 2, transcripts: 2 },
        })
      }),
    ),
  )

  it.effect(
    'deletes a content that only deleted stream events referred to, and keeps one that a process event refers to',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, messages, ended } = yield* taskWithOutput(
            database,
            project,
          )
          // No stream type of this issue holds a reference, so the owner
          // writes the references by hand.
          const [one, two] = messages
          // The database takes a content only under the digest of its text.
          const only = sha256('only')
          const shared = sha256('shared')
          yield* database.owner.query(
            `insert into contents (task, digest, size, text) values
               ($1, $2, 4, 'only'), ($1, $3, 6, 'shared')`,
            [task, only, shared],
          )
          for (const [cursor, digest] of [
            [one?.cursor, only],
            [two?.cursor, only],
            [two?.cursor, shared],
            [ended.cursor, shared],
          ]) {
            yield* database.owner.query(
              `insert into event_contents (task, position, digest)
               select task, position, $3 from events
                where task = $1 and cursor = $2`,
              [task, cursor, digest],
            )
          }
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          yield* applyRetention()
          assert.deepStrictEqual(
            yield* database.owner.query(
              'select digest from contents order by digest',
            ),
            [{ digest: shared }],
          )
        }),
      ),
  )

  it.effect('reads the time inside a transaction', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task } = yield* taskWithOutput(database, project)
        yield* end(task)
        yield* TestClock.adjust(90 * day)
        // A clock that asks twice for the id of the transaction it reads on,
        // and counts the reads whose two answers differ.
        let outside = 0
        const clock = TransactionClock.of({
          time: (tx) =>
            Effect.gen(function* () {
              const xact = 'select pg_current_xact_id()::text as id'
              const [first] = yield* tx.query(xact)
              const [second] = yield* tx.query(xact)
              if (first?.id !== second?.id) outside += 1
              return yield* DateTime.now
            }),
        })
        assert.strictEqual(
          yield* applyRetention().pipe(
            Effect.provideService(TransactionClock, clock),
          ),
          1,
        )
        assert.strictEqual(outside, 0)
      }),
    ),
  )

  it.effect('does nothing for the task in a second round', () =>
    withDatabase((database) =>
      Effect.gen(function* () {
        const project = yield* applyProject()
        const { task } = yield* taskWithOutput(database, project)
        yield* end(task)
        yield* TestClock.adjust(90 * day)
        assert.strictEqual(yield* applyRetention(), 1)
        const thread = yield* readThread(database.app, task)
        yield* TestClock.adjust(day)
        assert.strictEqual(yield* applyRetention(), 0)
        assert.deepStrictEqual(yield* readThread(database.app, task), thread)
      }),
    ),
  )

  it.effect(
    'covers a cancelled task, and leaves alone a task that has not ended and a task of a project that sets no time, also after a year',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const kept = yield* applyProject({ stream: null, name: 'kept' })
          const cancelled = yield* taskWithOutput(database, project)
          const open = yield* taskWithOutput(database, project, { number: 2 })
          const other = yield* taskWithOutput(database, kept)
          yield* end(cancelled.task, 'cancelled')
          yield* end(other.task)
          yield* TestClock.adjust(365 * day)
          assert.strictEqual(yield* applyRetention(), 1)
          assert.lengthOf(yield* streamOf(database.app, cancelled.task), 0)
          assert.lengthOf(yield* streamOf(database.app, open.task), 2)
          assert.lengthOf(yield* streamOf(database.app, other.task), 2)
        }),
      ),
  )

  it.effect(
    'covers the tasks that ended before, when a project sets the time with a later apply',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject({ stream: null })
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(2 * day)
          assert.strictEqual(yield* applyRetention(), 0)
          yield* applyProject({ stream: '1d' })
          assert.strictEqual(yield* applyRetention(), 1)
          assert.lengthOf(yield* streamOf(database.app, task), 0)
        }),
      ),
  )

  it.effect(
    'checks again under the lock that the task has ended and that its output was not deleted',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          // Two rounds find the task and wait behind a holder of its lock.
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            database.owner.transaction((tx) =>
              tx
                .query('select 1 from tasks where id = $1 for update', [task])
                .pipe(
                  Effect.andThen(Deferred.succeed(locked, undefined)),
                  Effect.andThen(Deferred.await(release)),
                ),
            ),
          )
          yield* Deferred.await(locked)
          const first = yield* Effect.forkChild(applyRetention())
          const second = yield* Effect.forkChild(applyRetention())
          yield* untilWaiting(database.owner, 2)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          assert.strictEqual(
            (yield* Fiber.join(first)) + (yield* Fiber.join(second)),
            1,
          )
          const applied = (yield* processOf(database.app, task)).filter(
            (event) => event.type === 'retention.applied',
          )
          assert.lengthOf(applied, 1)
        }),
      ),
  )

  it.effect(
    'leaves a task that was opened again while a round waited for its lock',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const reopen = yield* Effect.forkChild(
            withTask(task, ({ append, save }) =>
              Effect.gen(function* () {
                yield* save({ state: 'open' })
                yield* append({
                  type: 'comment.added',
                  payload: { text: 'Opened again.' },
                  actor: engine,
                })
                yield* Deferred.succeed(locked, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(locked)
          const round = yield* Effect.forkChild(applyRetention())
          yield* untilWaiting(database.owner, 1)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(reopen)
          assert.strictEqual(yield* Fiber.join(round), 0)
          assert.lengthOf(yield* streamOf(database.app, task), 2)
        }),
      ),
  )

  // Why: a round reads the time that a project keeps output before it waits
  // for the lock of a task, and an apply can change that time meanwhile.
  it.effect(
    'leaves a task whose project stopped retention while a round waited for its lock',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holding = yield* Effect.forkChild(
            withTask(task, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(locked, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(locked)
          const round = yield* Effect.forkChild(applyRetention())
          yield* untilWaiting(database.owner, 1)
          yield* applyProject({ stream: null })
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holding)
          assert.strictEqual(yield* Fiber.join(round), 0)
          assert.lengthOf(yield* streamOf(database.app, task), 2)
        }),
      ),
  )

  // Why: an open attempt has no end that holds the number and the last hash
  // of its output, so the thread could not say what was deleted.
  it.effect(
    'leaves a task while one of its attempts is open, and deletes once the attempt has ended',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, run } = yield* taskWithOutput(database, project)
          const second = { actor: engine, run, attempt: 2 } as const
          yield* withTask(task, ({ append }) =>
            append({ type: 'run.started', payload: {}, ...second }),
          )
          yield* withTask(task, ({ append }) =>
            append({
              type: 'agent.message',
              payload: { text: 'still at work' },
              ...second,
              actor: planner,
              trust: 'agent',
            }),
          )
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          assert.strictEqual(yield* applyRetention(), 0)
          assert.lengthOf(yield* streamOf(database.app, task), 3)
          yield* withTask(task, ({ append }) =>
            append({
              type: 'run.ended',
              payload: { state: 'failed', active_ms: 0 },
              ...second,
            }),
          )
          assert.strictEqual(yield* applyRetention(), 1)
          assert.lengthOf(yield* streamOf(database.app, task), 0)
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: true,
            events: 7,
            retention: [
              { run, attempt: 1, stream_events: 2 },
              { run, attempt: 2, stream_events: 1 },
            ],
          })
        }),
      ),
  )

  it.effect(
    'dies and commits nothing when the function deletes another number of events than was counted',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, messages } = yield* taskWithOutput(database, project)
          yield* end(task)
          // A fault by hand: a stream event comes in with retention.applied.
          yield* database.owner.query(`
            create function add_stream_event() returns trigger
              language plpgsql as $$
            begin
              insert into events
                (task, position, cursor, class, type, v, actor, trust, run,
                 attempt, payload, salt, payload_hash, prev_hash, hash_v,
                 hash, at)
              select task, 1000, 'added', class, type, v, actor, trust, run,
                     attempt, payload, salt, payload_hash, prev_hash, hash_v,
                     hash, at
                from events where task = new.task and class = 'stream'
               limit 1;
              return new;
            end
            $$;
            create trigger add_stream_event after insert on events
              for each row when (new.type = 'retention.applied')
              execute function add_stream_event();
          `)
          yield* TestClock.adjust(90 * day)
          const exit = yield* Effect.exit(applyRetention())
          assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
          assert.deepStrictEqual(yield* streamOf(database.app, task), messages)
          assert.isFalse(
            (yield* processOf(database.app, task)).some(
              (event) => event.type === 'retention.applied',
            ),
          )
          assert.deepStrictEqual(
            yield* database.app.query(
              `select tasks.stream_deleted_at, transcripts.state
                 from tasks join transcripts on transcripts.task = tasks.id
                where tasks.id = $1`,
              [task],
            ),
            [{ stream_deleted_at: null, state: 'stored' }],
          )
        }),
      ),
  )
})

describe('the check of a thread after retention', () => {
  it.effect(
    'fits, and names each attempt whose output retention deleted with the number that its end holds',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, run } = yield* taskWithOutput(database, project, {
            messages: 3,
          })
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          yield* applyRetention()
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: true,
            // task.created, run.started, run.ended, task.finished and
            // retention.applied.
            events: 5,
            retention: [{ run, attempt: 1, stream_events: 3 }],
          })
        }),
      ),
  )

  it.effect(
    'does not fit output that is missing without retention.applied',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, ended } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* database.owner.query(
            `delete from events where task = $1 and class = 'stream'`,
            [task],
          )
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: ended.cursor,
            type: 'run.ended',
            field: 'stream',
          })
        }),
      ),
  )

  it.effect(
    'does not fit output of which a part is missing, also with retention.applied',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, messages, ended } = yield* taskWithOutput(
            database,
            project,
          )
          yield* end(task)
          yield* appendApplied(task, 1)
          yield* database.owner.query(
            'delete from events where task = $1 and cursor = $2',
            [task, messages[1]?.cursor],
          )
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: ended.cursor,
            type: 'run.ended',
            field: 'stream',
          })
        }),
      ),
  )
  // Why: retention.applied says how many stream events retention deleted.
  // Output that went before retention ran is not in that number, and the
  // ends of the attempts still hold it.
  it.effect(
    'does not fit when output went before retention ran: the ends hold more events than retention.applied says it deleted',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, run } = yield* taskWithOutput(database, project, {
            messages: 3,
          })
          const second = { actor: engine, run, attempt: 2 } as const
          yield* withTask(task, ({ append }) =>
            append({ type: 'run.started', payload: {}, ...second }),
          )
          yield* withTask(task, ({ append }) =>
            append({
              type: 'agent.message',
              payload: { text: 'the output that stays' },
              ...second,
              actor: planner,
              trust: 'agent',
            }),
          )
          yield* withTask(task, ({ append }) =>
            append({
              type: 'run.ended',
              payload: { state: 'succeeded', active_ms: 0 },
              ...second,
            }),
          )
          yield* end(task)
          // The whole output of the first attempt goes by hand.
          yield* database.owner.query(
            `delete from events
              where task = $1 and class = 'stream' and attempt = 1`,
            [task],
          )
          yield* TestClock.adjust(90 * day)
          assert.strictEqual(yield* applyRetention(), 1)
          const applied = (yield* readThread(database.app, task)).at(-1)
          if (applied?.type !== 'retention.applied') {
            return assert.fail('the thread does not end with retention.applied')
          }
          // What retention counted: the one event that was still there.
          assert.deepInclude(applied.payload, {
            deleted: { stream_events: 1, transcripts: 2 },
          })
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: applied.cursor,
            type: 'retention.applied',
            field: 'stream',
          })
        }),
      ),
  )

  it.effect(
    'does not fit when retention.applied says that it deleted more events than the ends hold',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task } = yield* taskWithOutput(database, project)
          yield* end(task)
          const applied = yield* appendApplied(task, 5)
          yield* deleteStreamEvents(database.app, task)
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: applied.cursor,
            type: 'retention.applied',
            field: 'stream',
          })
        }),
      ),
  )

  // Why: retention.applied allows the output that was there before it, and
  // not the output of an attempt that started later.
  it.effect(
    'does not fit output that is missing from an attempt that started after retention.applied',
    () =>
      withDatabase((database) =>
        Effect.gen(function* () {
          const project = yield* applyProject()
          const { task, run } = yield* taskWithOutput(database, project)
          yield* end(task)
          yield* TestClock.adjust(90 * day)
          assert.strictEqual(yield* applyRetention(), 1)
          // A task that is at work again, by hand: nothing opens a task
          // again in 0.1.
          yield* database.owner.query(
            `update tasks set state = 'open' where id = $1`,
            [task],
          )
          const later = { actor: engine, run, attempt: 2 } as const
          yield* withTask(task, ({ append }) =>
            append({ type: 'run.started', payload: {}, ...later }),
          )
          yield* withTask(task, ({ append }) =>
            append({
              type: 'agent.message',
              payload: { text: 'later output' },
              ...later,
              actor: planner,
              trust: 'agent',
            }),
          )
          const ended = yield* withTask(task, ({ append }) =>
            append({
              type: 'run.ended',
              payload: { state: 'succeeded', active_ms: 0 },
              ...later,
            }),
          )
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: true,
            events: 8,
            retention: [{ run, attempt: 1, stream_events: 2 }],
          })
          yield* database.owner.query(
            `delete from events where task = $1 and class = 'stream'`,
            [task],
          )
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: ended.cursor,
            type: 'run.ended',
            field: 'stream',
          })
        }),
      ),
  )
})
