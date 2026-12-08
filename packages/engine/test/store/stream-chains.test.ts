import { assert, describe, it } from '@effect/vitest'
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Schema } from 'effect'
import { Database } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import { type EventTypeEntry, eventTypes } from '../../src/store/event-types.ts'
import { newId } from '../../src/store/ids.ts'
import { readThread, threadHead, verifyThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { comment, ids, insertRun, withStore } from '../helpers/store.ts'

const engine: Actor = { kind: 'engine', id: 'engine' }
const planner: Actor = { kind: 'agent', id: 'planner' }

// The events of a run, each in a change of its own.
const started = (attempt: number, run: string = ids.run) =>
  withTask(ids.task, ({ append }) =>
    append({ type: 'run.started', payload: {}, actor: engine, run, attempt }),
  )

const message = (text: string, attempt = 1, run: string = ids.run) =>
  withTask(ids.task, ({ append }) =>
    append({
      type: 'agent.message',
      payload: { text },
      actor: planner,
      trust: 'agent',
      run,
      attempt,
    }),
  )

const ended = (attempt: number, run: string = ids.run) =>
  withTask(ids.task, ({ append }) =>
    append({
      type: 'run.ended',
      payload: { state: 'succeeded', active_ms: 0 },
      actor: engine,
      run,
      attempt,
    }),
  )

// An event of a type of the test's own that ends an attempt, registered for
// this change alone.
const lost = (names: { readonly run?: string; readonly attempt?: number }) => {
  const registry: Record<string, EventTypeEntry> = eventTypes
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      registry['attempt.lost'] = {
        class: 'process',
        v: 1,
        payload: Schema.Struct({
          stream_events: Schema.optionalKey(Schema.Int),
          stream_hash: Schema.optionalKey(Schema.String),
        }),
        content: [],
        endsAttempt: true,
      }
    }),
    () =>
      withTask(ids.task, ({ append }) =>
        append({
          type: 'attempt.lost',
          payload: {},
          actor: engine,
          ...names,
        } as never),
      ),
    () => Effect.sync(() => delete registry['attempt.lost']),
  )
}

// The thread of the task of the helpers, as a client reads it.
const thread = Effect.flatMap(Database, (database) =>
  readThread(database, ids.task),
)

// The message of the defect that an effect died with.
const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit) || !Cause.hasDies(exit.cause)) {
      return 'the effect did not die'
    }
    return String((Cause.squash(exit.cause) as Error).message)
  })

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

describe('the chains of a thread', () => {
  it.effect(
    'a process event names the process event before it, whatever output lies between',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const first = yield* comment('first')
          const start = yield* started(1)
          yield* message('one')
          yield* message('two')
          const second = yield* comment('second')
          assert.strictEqual(start.prev_hash, first.hash)
          assert.strictEqual(second.prev_hash, start.hash)
        }),
      ),
  )

  it.effect(
    'a stream event names the one before it in its attempt, and a new attempt starts a new chain',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const start = yield* started(1)
          const one = yield* message('one')
          yield* comment('between')
          const two = yield* message('two')
          yield* ended(1)
          const restart = yield* started(2)
          const three = yield* message('three', 2)
          assert.strictEqual(one.class, 'stream')
          assert.strictEqual(one.prev_hash, start.hash)
          assert.strictEqual(two.prev_hash, one.hash)
          assert.strictEqual(three.prev_hash, restart.hash)
        }),
      ),
  )

  it.effect(
    'the end of an attempt holds the number of its stream events and the hash of the last one',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          yield* started(1)
          yield* message('one')
          const two = yield* message('two')
          const end = yield* ended(1)
          assert.deepStrictEqual(end.payload, {
            state: 'succeeded',
            active_ms: 0,
            stream_events: 2,
            stream_hash: two.hash,
          })
          const [read] = yield* readThread(owner, ids.task, {
            after: two.cursor,
          })
          assert.deepStrictEqual(read, end)
        }),
      ),
  )

  it.effect('an attempt without output names its run.started event', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        const start = yield* started(1)
        const end = yield* ended(1)
        assert.deepStrictEqual(end.payload, {
          state: 'succeeded',
          active_ms: 0,
          stream_events: 0,
          stream_hash: start.hash,
        })
      }),
    ),
  )

  it.effect(
    'the end of a run that was never started holds neither member',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          // It names its run and no attempt: none has started.
          const end = yield* withTask(ids.task, ({ append }) =>
            append({
              type: 'run.ended',
              payload: { state: 'cancelled', active_ms: 0 },
              actor: engine,
              run: ids.run,
            }),
          )
          assert.deepStrictEqual(end.payload, {
            state: 'cancelled',
            active_ms: 0,
          })
          assert.strictEqual(end.attempt, undefined)
        }),
      ),
  )

  it.effect('the second end of an attempt holds neither member', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* started(1)
        yield* ended(1)
        const again = yield* ended(1)
        assert.deepStrictEqual(again.payload, {
          state: 'succeeded',
          active_ms: 0,
        })
      }),
    ),
  )

  it.effect('a registered type that ends an attempt gets the two members', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* started(1)
        const one = yield* message('one')
        const end = yield* lost({ run: ids.run, attempt: 1 })
        assert.deepStrictEqual(end.payload, {
          stream_events: 1,
          stream_hash: one.hash,
        })
        // The chain is closed.
        assert.include(yield* defectOf(message('two')), ids.run)
      }),
    ),
  )

  it.effect.each([
    {
      what: 'that names no run',
      write: () =>
        withTask(ids.task, ({ append }) =>
          append({
            type: 'agent.message',
            payload: { text: 'x' },
            actor: planner,
            trust: 'agent',
          }),
        ),
    },
    {
      what: 'whose run is not there',
      write: () =>
        Effect.flatMap(newId('run', DateTime.makeUnsafe(0)), (run) =>
          message('x', 1, run),
        ),
    },
    {
      what: 'whose attempt is not the newest of its run',
      write: () =>
        ended(1).pipe(
          Effect.andThen(started(2)),
          Effect.andThen(message('x', 1)),
        ),
    },
    {
      what: 'after the end of its attempt',
      write: () => Effect.andThen(ended(1), message('x', 1)),
    },
  ])('refuses a stream event $what with a defect', ({ write }) =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* started(1)
        const message = yield* defectOf(write())
        assert.include(message, 'agent.message')
        const events = yield* thread
        assert.deepStrictEqual(
          events.filter((event) => event.class === 'stream'),
          [],
        )
      }),
    ),
  )

  // Why: such an end would put an attempt into the thread that no
  // run.started event started.
  it.effect(
    'refuses an end that names an attempt of a run that never started, with a defect',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const defect = yield* defectOf(lost({ run: ids.run, attempt: 1 }))
          assert.include(defect, 'attempt.lost')
          assert.deepStrictEqual(yield* thread, [])
          // The end of such a run names the run alone.
          const end = yield* lost({ run: ids.run })
          assert.strictEqual(end.run, ids.run)
          assert.strictEqual(end.attempt, undefined)
        }),
      ),
  )

  it.effect.each([
    { what: 'that names no run', write: () => lost({ attempt: 1 }) },
    {
      what: 'whose run is not there',
      write: () =>
        Effect.flatMap(newId('run', DateTime.makeUnsafe(0)), (run) =>
          lost({ run, attempt: 1 }),
        ),
    },
    { what: 'that names no attempt', write: () => lost({ run: ids.run }) },
    {
      what: 'whose attempt is not the newest of its run',
      // The first attempt ends, so that the second one can start.
      write: () =>
        ended(1).pipe(
          Effect.andThen(started(2)),
          Effect.andThen(lost({ run: ids.run, attempt: 1 })),
        ),
    },
  ])('refuses an end of an attempt $what with a defect', ({ write }) =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* started(1)
        yield* message('one')
        const defect = yield* defectOf(write())
        assert.include(defect, 'attempt.lost')
        const events = yield* thread
        assert.isFalse(events.some((event) => event.type === 'attempt.lost'))
      }),
    ),
  )

  it.effect.each([
    {
      what: 'whose run is not there',
      write: () =>
        Effect.flatMap(newId('run', DateTime.makeUnsafe(0)), (run) =>
          started(1, run),
        ),
    },
    {
      what: 'of an attempt that is not newer than the newest',
      write: () => Effect.andThen(started(2), started(2)),
    },
  ])('refuses a run.started $what with a defect', ({ write }) =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        const message = yield* defectOf(write())
        assert.include(message, 'run.started')
        const events = yield* thread
        assert.isAtMost(events.length, 1)
      }),
    ),
  )

  it.effect('locks the row of the run after the task for a stream event', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        const start = yield* started(1)
        const locked = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* Effect.forkChild(
          owner.transaction((tx) =>
            tx
              .query('select 1 from runs where id = $1 for update', [ids.run])
              .pipe(
                Effect.andThen(Deferred.succeed(locked, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
          ),
        )
        yield* Deferred.await(locked)
        const writer = yield* Effect.forkChild(message('one'))
        yield* untilWaiting(owner, 1)
        // The writer holds the lock of the task while it waits for the run.
        const other = yield* Effect.forkChild(comment('later'))
        yield* untilWaiting(owner, 2)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        const one = yield* Fiber.join(writer)
        const later = yield* Fiber.join(other)
        assert.deepStrictEqual(yield* thread, [start, one, later])
      }),
    ),
  )

  // Why: the run holds the chain of one attempt. A new attempt would take
  // its place, and the end of the attempt before would then hold neither
  // member, which the check of the thread does not take.
  it.effect(
    'refuses a run.started while the attempt before it is open, and keeps its chain',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const start = yield* started(1)
          const one = yield* message('one')
          const refused = yield* defectOf(started(2))
          assert.include(refused, 'run.started')
          assert.include(refused, 'open')
          const end = yield* ended(1)
          assert.deepStrictEqual(end.payload, {
            state: 'succeeded',
            active_ms: 0,
            stream_events: 1,
            stream_hash: one.hash,
          })
          const events = yield* thread
          assert.deepStrictEqual(
            events.map((event) => event.cursor),
            [start.cursor, one.cursor, end.cursor],
          )
          const database = yield* Database
          assert.deepStrictEqual(yield* verifyThread(database, ids.task), {
            fits: true,
            events: 3,
          })
        }),
      ),
  )

  // Why: `append` alone writes the two members of the chain. An end that
  // brought its own would be stored where no chain is open, and the check of
  // the thread would then refuse the thread.
  it.effect.each([
    { what: 'of an open attempt', before: () => started(1) },
    { what: 'of a run that was never started', before: () => Effect.void },
    {
      what: 'of an attempt that has ended',
      before: () => Effect.andThen(started(1), ended(1)),
    },
  ])(
    'refuses an end $what whose caller gives a member of the chain',
    ({ before }) =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          yield* before()
          const count = (yield* thread).length
          for (const member of [
            { stream_events: 0 },
            { stream_hash: '0'.repeat(64) },
          ]) {
            const refused = yield* defectOf(
              withTask(ids.task, ({ append }) =>
                append({
                  type: 'run.ended',
                  payload: { state: 'succeeded', active_ms: 0, ...member },
                  actor: engine,
                  run: ids.run,
                  attempt: 1,
                }),
              ),
            )
            assert.include(refused, 'run.ended')
            assert.include(refused, Object.keys(member)[0] ?? '')
          }
          assert.strictEqual((yield* thread).length, count)
        }),
      ),
  )

  it.effect('run.started writes one raw transcript row for each attempt', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* started(1)
        yield* ended(1)
        yield* started(2)
        const rows = yield* app.query(
          'select run, attempt, task, state from transcripts order by attempt',
        )
        assert.deepStrictEqual(rows, [
          { run: ids.run, attempt: 1, task: ids.task, state: 'stored' },
          { run: ids.run, attempt: 2, task: ids.task, state: 'stored' },
        ])
      }),
    ),
  )
})

// A thread with two attempts of one run and output in each.
const twoAttempts = Effect.gen(function* () {
  yield* comment('first')
  yield* started(1)
  const one = yield* message('one')
  const two = yield* message('two')
  const three = yield* message('three')
  const end = yield* ended(1)
  yield* started(2)
  const four = yield* message('four', 2)
  yield* ended(2)
  return { one, two, three, end, four }
})

const deleteByHand = (owner: Database['Service'], cursor: string) =>
  owner.query('delete from events where task = $1 and cursor = $2', [
    ids.task,
    cursor,
  ])

describe('the check of the output of an attempt', () => {
  it.effect('fits a thread with two attempts and output in each', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* twoAttempts
        assert.deepStrictEqual(yield* verifyThread(app, ids.task), {
          fits: true,
          events: 9,
        })
      }),
    ),
  )

  it.effect(
    'names the end of the attempt when its last stream event was deleted by hand',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const { three, end } = yield* twoAttempts
          yield* deleteByHand(owner, three.cursor)
          assert.deepStrictEqual(yield* verifyThread(app, ids.task), {
            fits: false,
            cursor: end.cursor,
            type: 'run.ended',
            field: 'stream',
          })
        }),
      ),
  )

  it.effect(
    'names the end of the attempt when all its stream events were deleted by hand',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const { one, two, three, end } = yield* twoAttempts
          for (const event of [one, two, three]) {
            yield* deleteByHand(owner, event.cursor)
          }
          assert.deepStrictEqual(yield* verifyThread(app, ids.task), {
            fits: false,
            cursor: end.cursor,
            type: 'run.ended',
            field: 'stream',
          })
        }),
      ),
  )

  it.effect('names the stream event that follows a deleted one', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        const { two, three } = yield* twoAttempts
        yield* deleteByHand(owner, two.cursor)
        assert.deepStrictEqual(yield* verifyThread(app, ids.task), {
          fits: false,
          cursor: three.cursor,
          type: 'agent.message',
          field: 'prev_hash',
        })
      }),
    ),
  )
})

describe('a thread with output', () => {
  it.effect(
    'has as its head its newest process event, also when a stream event is newer',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const start = yield* started(1)
          yield* message('one')
          assert.deepStrictEqual(yield* threadHead(app, ids.task), {
            task: ids.task,
            cursor: start.cursor,
            hash: start.hash,
          })
        }),
      ),
  )

  it.effect('is read for one class alone', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        const first = yield* comment('first')
        const start = yield* started(1)
        const one = yield* message('one')
        const end = yield* ended(1)
        assert.deepStrictEqual(
          yield* readThread(app, ids.task, { class: 'process' }),
          [first, start, end],
        )
        assert.deepStrictEqual(
          yield* readThread(app, ids.task, { class: 'stream' }),
          [one],
        )
      }),
    ),
  )
})
