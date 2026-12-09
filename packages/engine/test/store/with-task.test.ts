import { assert, describe, it } from '@effect/vitest'
import { Cause, DateTime, Deferred, Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { CanonicalError } from '../../src/store/canonical.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask, newTask, queuedRun } from '../helpers/engine.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

const zeros = '0'.repeat(64)

// The thread of the task, as a client reads it.
const thread = (task: string) =>
  Effect.flatMap(Database, (database) => readThread(database, task))

// The message of the defect that an effect died with.
const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit) || !Cause.hasDies(exit.cause)) {
      return 'the effect did not die'
    }
    return String((Cause.squash(exit.cause) as Error).message)
  })

// The number of sessions of this database that wait for a lock.
const waitingForLock = (owner: Database['Service']) =>
  owner
    .query(
      `select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
        where not l.granted and a.datname = current_database()`,
    )
    .pipe(Effect.map(([row]) => Number(row?.n)))

const untilWaitingForLock = (owner: Database['Service']) =>
  Effect.gen(function* () {
    while ((yield* waitingForLock(owner)) === 0) yield* Effect.yieldNow
  })

describe('a change to a task', () => {
  it.effect('appends an event with the time of the context', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task: id } = yield* createProjectAndTask
        const before = yield* thread(id)
        yield* TestClock.adjust('5 seconds')
        const { task, at, event } = yield* withTask(
          id,
          ({ task, at, append }) =>
            Effect.map(
              append({
                type: 'comment.added',
                payload: { text: 'Looks good.' },
                actor: alice,
              }),
              (event) => ({ task, at, event }),
            ),
        )
        assert.strictEqual(task.id, id)
        assert.strictEqual(DateTime.toEpochMillis(at), 5_000)
        assert.strictEqual(event.at, '1970-01-01T00:00:05.000Z')
        assert.strictEqual(event.task, id)
        assert.strictEqual(event.type, 'comment.added')
        assert.strictEqual(event.class, 'process')
        assert.strictEqual(event.v, 1)
        assert.strictEqual(event.trust, 'external')
        assert.strictEqual(event.hash_v, 1)
        assert.deepStrictEqual(event.actor, alice)
        assert.deepStrictEqual(event.payload, { text: 'Looks good.' })
        assert.match(event.salt ?? '', /^[0-9a-f]{32}$/)
        // The chain begins at zeros, and the event follows the end of it.
        assert.strictEqual(before[0]?.prev_hash, zeros)
        assert.strictEqual(event.prev_hash, before.at(-1)?.hash)
        assert.isFalse('run' in event || 'attempt' in event)
        assert.deepStrictEqual(yield* thread(id), [...before, event])
        // The time of the last change of the task is the time of the event.
        yield* TestClock.adjust('1 second')
        const updated = yield* withTask(id, ({ task }) =>
          Effect.succeed(task.updatedAt),
        )
        assert.strictEqual(DateTime.toEpochMillis(updated), 5_000)
      }),
    ),
  )

  it.effect('gives an event the trust level, the run and the attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const run = yield* queuedRun(task)
        const before = yield* thread(task)
        const event = yield* withTask(task, ({ append }) =>
          append({
            type: 'comment.added',
            payload: { text: 'Done.' },
            actor: { kind: 'agent', id: 'planner' },
            trust: 'agent',
            run,
            attempt: 2,
          }),
        )
        assert.strictEqual(event.trust, 'agent')
        assert.strictEqual(event.run, run)
        assert.strictEqual(event.attempt, 2)
        assert.deepStrictEqual(yield* thread(task), [...before, event])
      }),
    ),
  )

  it.effect(
    'dies when an event names a run that is not a run of its task, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* createProjectAndTask
          // A run of a second task: a removal of an event that named it
          // would give up the transcripts of that other task.
          const other = yield* createTask(newTask(project))
          const elsewhere = yield* queuedRun(other.id)
          const before = yield* thread(task)
          const queued = (run: string) =>
            withTask(task, ({ append }) =>
              append({
                type: 'run.queued',
                payload: { stage: 'plan', entry: 1, kind: 'agent' },
                actor: alice,
                run,
              }),
            )
          assert.include(
            yield* defectOf(queued(elsewhere)),
            `names the run ${elsewhere}, which is no run of the task ${task}`,
          )
          const missing = 'run_01m904j938e4ysf3bc1z9s07zk'
          assert.include(
            yield* defectOf(queued(missing)),
            `names the run ${missing}, which is no run of the task ${task}`,
          )
          assert.deepStrictEqual(yield* thread(task), before)
        }),
      ),
  )

  it.effect('fails with NotFoundError for a task that is not there', () =>
    withStore(() =>
      Effect.gen(function* () {
        const unknown = yield* newId('tsk', DateTime.makeUnsafe(0))
        const error = yield* Effect.flip(
          withTask(unknown, () => Effect.succeed('read')),
        )
        assert.instanceOf(error, NotFoundError)
        assert.strictEqual(error._tag, 'NotFoundError')
        assert.strictEqual(error.what, 'task')
      }),
    ),
  )

  it.effect(
    'leaves no event when the body fails, and the end of the chain as before',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = yield* thread(task)
          const first = yield* comment(task, 'first')
          const failed = yield* Effect.flip(
            withTask(task, ({ append }) =>
              append({
                type: 'comment.added',
                payload: { text: 'second' },
                actor: alice,
              }).pipe(Effect.andThen(Effect.fail('stopped' as const))),
            ),
          )
          assert.strictEqual(failed, 'stopped')
          assert.deepStrictEqual(yield* thread(task), [...before, first])
          const third = yield* comment(task, 'third')
          assert.strictEqual(third.prev_hash, first.hash)
          assert.strictEqual(
            third.cursor,
            (yield* thread(task))[before.length + 1]?.cursor,
          )
        }),
      ),
  )

  it.effect('dies when the body saved the task and appended nothing', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task: id } = yield* createProjectAndTask
        const message = yield* defectOf(
          withTask(id, ({ save }) => save({ title: 'Renamed' })),
        )
        assert.include(message, 'appended no event')
        const title = yield* withTask(id, ({ task }) =>
          Effect.succeed(task.title),
        )
        assert.strictEqual(title, 'Add a health check')
      }),
    ),
  )

  it.effect('keeps a save together with its event', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task: id } = yield* createProjectAndTask
        yield* TestClock.adjust('3 seconds')
        yield* withTask(id, ({ save, append }) =>
          Effect.andThen(
            save({ title: 'Add a health check route' }),
            append({
              type: 'comment.added',
              payload: { text: 'Renamed.' },
              actor: alice,
            }),
          ),
        )
        const task = yield* withTask(id, ({ task }) => Effect.succeed(task))
        assert.strictEqual(task.title, 'Add a health check route')
        assert.strictEqual(DateTime.toEpochMillis(task.updatedAt), 3_000)
      }),
    ),
  )

  it.effect('lets a body that only reads pass', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task: id } = yield* createProjectAndTask
        const before = yield* thread(id)
        const state = yield* withTask(id, ({ task }) =>
          Effect.succeed(task.state),
        )
        assert.strictEqual(state, 'open')
        assert.deepStrictEqual(yield* thread(id), before)
      }),
    ),
  )

  it('takes a body that needs no service', () => {
    const change = withTask(
      'tsk_01m904g9m0fparxt416r4hcvvb',
      () =>
        // @ts-expect-error The body of a change takes no service.
        // @effect-diagnostics-next-line missingEffectContext:off
        Database,
    )
    assert.isDefined(change)
  })
})

describe('append', () => {
  it.effect(
    'refuses a type that is not registered, with a defect that names it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = yield* thread(task)
          // One of the seven types of 0.2.
          const message = yield* defectOf(
            withTask(task, ({ append }) =>
              append({
                type: 'task.read',
                payload: {},
                actor: alice,
              } as never),
            ),
          )
          assert.include(message, 'task.read')
          assert.deepStrictEqual(yield* thread(task), before)
        }),
      ),
  )

  it.effect.each([
    { what: 'a member of another type', payload: { text: 1 } },
    { what: 'a missing member', payload: {} },
    { what: 'an unknown member', payload: { text: 'x', title: 'y' } },
  ])(
    'refuses a payload with $what, with a defect that names the type',
    ({ payload }) =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = yield* thread(task)
          const message = yield* defectOf(
            withTask(task, ({ append }) =>
              append({
                type: 'comment.added',
                payload,
                actor: alice,
              } as never),
            ),
          )
          assert.include(message, 'comment.added')
          assert.deepStrictEqual(yield* thread(task), before)
        }),
      ),
  )

  it.effect(
    'fails with CanonicalError for a payload that the form refuses',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = yield* thread(task)
          const error = yield* Effect.flip(
            comment(task, 'half of a pair: \uD800'),
          )
          assert.instanceOf(error, CanonicalError)
          assert.strictEqual(error.at, '/text')
          assert.deepStrictEqual(yield* thread(task), before)
        }),
      ),
  )

  // `{"text":""}` around the text of a comment, in bytes.
  const around = 11

  it.effect('takes a payload whose canonical form is at the limit', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const text = 'x'.repeat(defaults.thread.payload - around)
        const event = yield* comment(task, text)
        assert.deepStrictEqual(event.payload, { text })
      }),
    ),
  )

  it.effect.each([
    {
      what: 'by one byte',
      text: 'x'.repeat(defaults.thread.payload - around + 1),
    },
    // Half as many characters as the limit has bytes, of two bytes each.
    {
      what: 'in bytes, with fewer characters',
      text: 'é'.repeat(defaults.thread.payload / 2),
    },
  ])(
    'refuses a payload above the limit $what, with a defect that names the limit',
    ({ text }) =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = yield* thread(task)
          const message = yield* defectOf(comment(task, text))
          assert.include(message, 'comment.added')
          assert.include(message, `${defaults.thread.payload} bytes`)
          assert.deepStrictEqual(yield* thread(task), before)
        }),
      ),
  )

  it.effect('gives two events with the same payload two salts and hashes', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const a = yield* comment(task, 'x')
        const b = yield* comment(task, 'x')
        assert.notStrictEqual(a.salt, b.salt)
        assert.notStrictEqual(a.payload_hash, b.payload_hash)
        // The SHA-256 of the canonical form of { "text": "x" } alone.
        const unsalted =
          'fcd1ccec08db6f78a81fee6c26da9e6b8d0d3ba58b4403713fffebcfaa6cf119'
        assert.notInclude([a.payload_hash, b.payload_hash], unsalted)
      }),
    ),
  )

  it.effect('chains twenty writes to one task at the same moment', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const before = yield* thread(task)
        const texts = Array.from({ length: 20 }, (_, index) => `${index}`)
        yield* Effect.forEach(texts, (text) => comment(task, text), {
          concurrency: 'unbounded',
        })
        const events = yield* thread(task)
        const length = before.length + 20
        assert.strictEqual(events.length, length)
        assert.strictEqual(new Set(events.map((e) => e.cursor)).size, length)
        assert.deepStrictEqual(
          events.map((event) => event.prev_hash),
          [zeros, ...events.slice(0, -1).map((event) => event.hash)],
        )
      }),
    ),
  )
})

describe('the time of a change', () => {
  it.effect('is read after the wait for the lock', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const locked = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* Effect.forkChild(
          withTask(task, () =>
            Effect.andThen(
              Deferred.succeed(locked, undefined),
              Deferred.await(release),
            ),
          ),
        )
        yield* Deferred.await(locked)
        const waiter = yield* Effect.forkChild(
          withTask(task, ({ at }) => Effect.succeed(at)),
        )
        yield* untilWaitingForLock(owner)
        yield* TestClock.adjust('5 seconds')
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        assert.strictEqual(
          DateTime.toEpochMillis(yield* Fiber.join(waiter)),
          5_000,
        )
      }),
    ),
  )

  // Live time: the holder sleeps for real, which the test clock does not move.
  it.live(
    'in production is later than the begin of the transaction that waited',
    () =>
      withStore(
        ({ owner }) =>
          Effect.gen(function* () {
            const { task } = yield* createProjectAndTask
            const locked = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const holder = yield* Effect.forkChild(
              withTask(task, () =>
                Effect.andThen(
                  Deferred.succeed(locked, undefined),
                  Deferred.await(release),
                ),
              ),
            )
            yield* Deferred.await(locked)
            const waiter = yield* Effect.forkChild(
              withTask(task, ({ tx, at }) =>
                tx.query('select now() as begun').pipe(
                  Effect.map(([row]) => ({
                    at: DateTime.toEpochMillis(at),
                    begun:
                      (row?.begun as Date | undefined)?.getTime() ?? Number.NaN,
                  })),
                ),
              ),
            )
            yield* untilWaitingForLock(owner)
            yield* Effect.sleep('200 millis')
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(holder)
            const { at, begun } = yield* Fiber.join(waiter)
            assert.isAtLeast(at - begun, 200)
          }),
        TransactionClock.layer,
      ),
  )
})
