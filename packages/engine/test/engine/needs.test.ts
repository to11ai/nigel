import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import {
  type BackgroundAction,
  runAction,
  workStep,
} from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  succeed,
  withProcess,
} from '../helpers/engine.ts'
import { driftOf } from '../helpers/fold.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// One stage: a task finishes when its one run succeeds.
const solo = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

const needing = (project: string, needs: ReadonlyArray<string>) =>
  createTask(newTask(project, { needs }))

const cancel = (task: string) =>
  cancelTask({ task, writer: 'person', actor: alice })

const rowOf = (task: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [row] = yield* database.query(
      'select state, reason, stage, course, needs from tasks where id = $1',
      [task],
    )
    const [runs] = yield* database.query(
      'select count(*)::int as n from runs where task = $1',
      [task],
    )
    const found: Record<string, unknown> = { ...row, runs: Number(runs?.n) }
    return found
  })

const backgroundRows = Effect.gen(function* () {
  const database = yield* Database
  return yield* database.query(
    'select task, kind, key from background order by task, kind, key',
  )
})

// Runs the rows of the background until none is left.
const drain = Effect.gen(function* () {
  while (yield* workStep) yield* Effect.void
})

const refusalOf = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.map(Effect.flip(effect), (error) => {
    assert.instanceOf(error, TaskRefusedError)
    return error as TaskRefusedError
  })

describe('a task with needs', () => {
  it.effect(
    'is blocked while a need is not finished: it enters no stage and queues no run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const first = yield* createTask(newTask(project))
          // Why the clock: a claim takes the run of the oldest task, and an
          // id holds the time to the millisecond.
          yield* TestClock.adjust('1 millis')
          const second = yield* createTask(newTask(project))
          yield* succeed(first.id, {})
          const blocked = yield* needing(project, [
            `issue-to-pr#${second.number}`,
            first.id,
          ])
          const events = yield* eventsOf(blocked.id)
          assert.deepStrictEqual(
            events.map(({ type }) => type),
            ['task.created', 'task.blocked'],
          )
          assert.deepInclude(events[0]?.payload as object, {
            needs: [first.id, second.id].sort(),
          })
          assert.deepStrictEqual(events[1]?.payload, { needs: [second.id] })
          assert.deepStrictEqual(yield* rowOf(blocked.id), {
            state: 'blocked',
            reason: null,
            stage: null,
            course: 'plan',
            needs: [first.id, second.id].sort(),
            runs: 0,
          })
        }),
      ),
  )

  it.effect('enters its start at once when every need is finished', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const first = yield* createTask(newTask(project))
        yield* succeed(first.id, {})
        const { id } = yield* needing(project, [`issue-to-pr#${first.number}`])
        assert.deepStrictEqual(
          (yield* eventsOf(id)).map(({ type }) => type),
          ['task.created', 'stage.entered', 'run.queued'],
        )
        assert.strictEqual((yield* rowOf(id)).state, 'open')
      }),
    ),
  )

  it.effect(
    'is refused when a need names no task of the project, and nothing is written',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const api = yield* applyFiles(
            named(withProcess(yield* fixtureFiles, solo), 'api'),
          )
          const elsewhere = yield* createTask(newTask(api.project))
          const { project } = yield* applyProcess(solo)
          const database = yield* Database
          // A task of another project, by its id and by its short form, and
          // a name of no task.
          for (const need of [elsewhere.id, 'api#1', 'issue-to-pr#7', 'plan']) {
            const refusal = yield* refusalOf(needing(project, [need]))
            assert.strictEqual(refusal.input, 'needs')
            assert.include(refusal.message, need)
          }
          const [row] = yield* database.query(
            'select count(*)::int as n from tasks where project = $1',
            [project],
          )
          assert.strictEqual(Number(row?.n), 0)
        }),
      ),
  )

  // Why: a change takes no lock that a change to another task can want, and
  // a task of another project is no need of this one.
  it.effect(
    'is refused for a task of another project without waiting for its lock',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const api = yield* applyFiles(
            named(withProcess(yield* fixtureFiles, solo), 'api'),
          )
          const elsewhere = yield* createTask(newTask(api.project))
          const { project } = yield* applyProcess(solo)
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            withTask(elsewhere.id, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(held)
          const creation = yield* Effect.forkChild(
            refusalOf(needing(project, [elsewhere.id])),
          )
          // The creation ends while the lock is held, or waits for it.
          let waited = false
          while (creation.pollUnsafe() === undefined) {
            if ((yield* waitingForLock(owner)) > 0) {
              waited = true
              break
            }
            yield* Effect.yieldNow
          }
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          const refusal = yield* Fiber.join(creation)
          assert.isFalse(waited)
          assert.strictEqual(refusal.input, 'needs')
          assert.include(refusal.message, elsewhere.id)
        }),
      ),
  )

  it.effect('is refused when a need was cancelled, with its id', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const first = yield* createTask(newTask(project))
        const second = yield* createTask(newTask(project))
        yield* cancel(second.id)
        const refusal = yield* refusalOf(
          needing(project, [first.id, second.id]),
        )
        assert.strictEqual(refusal.input, 'needs')
        assert.include(refusal.message, second.id)
        assert.notInclude(refusal.message, first.id)
      }),
    ),
  )

  // Why: a transaction that holds the locks of several tasks takes them in
  // the order of their ids, so two such transactions never wait for each
  // other.
  it.effect(
    'is created under the locks of its needs, taken in the order of their ids',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const made = [
            yield* createTask(newTask(project)),
            yield* createTask(newTask(project)),
          ]
          const [low, high] = made.map(({ id }) => id).sort() as [
            string,
            string,
          ]
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            withTask(high, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(held)
          const creation = yield* Effect.forkChild(
            needing(project, [high, low]),
          )
          while ((yield* waitingForLock(owner)) === 0) yield* Effect.yieldNow
          // The creation waits for the higher id and holds the lower one.
          const lower = yield* Effect.exit(
            owner.query(
              'select id from tasks where id = $1 for update nowait',
              [low],
            ),
          )
          assert.isTrue(lower._tag === 'Failure')
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          const { id } = yield* Fiber.join(creation)
          assert.strictEqual((yield* rowOf(id)).state, 'blocked')
        }),
      ),
  )
})

describe('the end of a needed task', () => {
  it.effect(
    'writes one unblock row for each blocked task that needs it, without the lock of that task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const needed = yield* createTask(newTask(project))
          // Why the clock: a claim takes the run of the oldest task, and an
          // id holds the time to the millisecond.
          yield* TestClock.adjust('1 millis')
          const other = yield* createTask(newTask(project))
          const first = yield* needing(project, [needed.id])
          const second = yield* needing(project, [needed.id, other.id])
          const left = yield* needing(project, [needed.id])
          const unrelated = yield* needing(project, [other.id])
          yield* cancel(left.id)
          // The change to a blocked task stays open while the needed task
          // finishes.
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            withTask(first.id, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(held)
          yield* succeed(needed.id, {})
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          assert.deepStrictEqual(
            yield* backgroundRows,
            [first.id, second.id].sort().map((task) => ({
              task,
              kind: 'unblock',
              key: needed.id,
            })),
          )
          assert.strictEqual((yield* rowOf(unrelated.id)).state, 'blocked')
        }),
      ),
  )

  it.effect('writes the rows when it is cancelled as well', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const needed = yield* createTask(newTask(project))
        const blocked = yield* needing(project, [needed.id])
        yield* cancel(needed.id)
        assert.deepStrictEqual(yield* backgroundRows, [
          { task: blocked.id, kind: 'unblock', key: needed.id },
        ])
      }),
    ),
  )
})

describe('the unblock action', () => {
  it.effect(
    'unblocks a task whose needs are all finished, and appends nothing when it runs again',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const needed = yield* createTask(newTask(project))
          const { id } = yield* needing(project, [needed.id])
          yield* succeed(needed.id, {})
          const action: BackgroundAction = {
            task: id,
            kind: 'unblock',
            key: needed.id,
          }
          yield* runAction(action)
          assert.deepStrictEqual(
            (yield* eventsOf(id)).map(({ type }) => type),
            [
              'task.created',
              'task.blocked',
              'task.unblocked',
              'stage.entered',
              'run.queued',
            ],
          )
          assert.deepStrictEqual(
            (yield* eventsOf(id)).find(({ type }) => type === 'task.unblocked')
              ?.payload,
            {},
          )
          assert.include(yield* rowOf(id), {
            state: 'open',
            stage: 'plan',
            runs: 1,
          })
          assert.deepStrictEqual(yield* backgroundRows, [])
          // The row runs twice: the second run finds it gone.
          yield* runAction(action)
          assert.strictEqual((yield* eventsOf(id)).length, 5)
          assert.deepStrictEqual(yield* driftOf(database.owner), [])
        }),
      ),
  )

  it.effect(
    'leaves a task blocked while a need is not finished, and deletes the row',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const done = yield* createTask(newTask(project))
          // Why the clock: a claim takes the run of the oldest task, and an
          // id holds the time to the millisecond.
          yield* TestClock.adjust('1 millis')
          const open = yield* createTask(newTask(project))
          const { id } = yield* needing(project, [done.id, open.id])
          yield* succeed(done.id, {})
          yield* drain
          assert.deepStrictEqual(
            (yield* eventsOf(id)).map(({ type }) => type),
            ['task.created', 'task.blocked'],
          )
          assert.strictEqual((yield* rowOf(id)).state, 'blocked')
          assert.deepStrictEqual(yield* backgroundRows, [])
          // The last need finishes, and the task starts.
          yield* succeed(open.id, {})
          yield* drain
          assert.include(yield* rowOf(id), { state: 'open', stage: 'plan' })
        }),
      ),
  )

  it.effect('makes the task need a decision when a need was cancelled', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const needed = yield* createTask(newTask(project))
        const { id } = yield* needing(project, [needed.id])
        yield* cancel(needed.id)
        yield* drain
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(events.at(-1), {
          type: 'task.needs_decision',
          payload: { reason: 'needed_task_cancelled' },
        })
        assert.include(yield* rowOf(id), {
          state: 'needs_decision',
          reason: 'needed_task_cancelled',
          runs: 0,
        })
        assert.deepStrictEqual(yield* driftOf(database.owner), [])
      }),
    ),
  )

  it.effect('deletes the row of a task that is no longer blocked', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const needed = yield* createTask(newTask(project))
        const { id } = yield* needing(project, [needed.id])
        yield* succeed(needed.id, {})
        yield* cancel(id)
        yield* drain
        assert.strictEqual((yield* eventsOf(id)).at(-1)?.type, 'task.cancelled')
        assert.deepStrictEqual(yield* backgroundRows, [])
      }),
    ),
  )
})

describe('a blocked task', () => {
  it.effect('cannot be moved, and can be cancelled', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const needed = yield* createTask(newTask(project))
        const { id } = yield* needing(project, [needed.id])
        const refusal = yield* refusalOf(
          moveTask({ task: id, stage: 'plan', writer: 'person', actor: alice }),
        )
        assert.strictEqual(refusal.input, 'state')
        assert.include(refusal.message, 'blocked')
        yield* cancel(id)
        assert.strictEqual((yield* rowOf(id)).state, 'cancelled')
      }),
    ),
  )

  it.effect(
    'is taken on without its needs by a move after a need was cancelled, and the move names the needs that were not finished',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const done = yield* createTask(newTask(project))
          // Why the clock: a claim takes the run of the oldest task, and an
          // id holds the time to the millisecond.
          yield* TestClock.adjust('1 millis')
          const cancelled = yield* createTask(newTask(project))
          const open = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 millis')
          const { id } = yield* needing(project, [
            done.id,
            cancelled.id,
            open.id,
          ])
          yield* succeed(done.id, {})
          yield* cancel(cancelled.id)
          yield* drain
          yield* moveTask({
            task: id,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          const moved = (yield* eventsOf(id)).find(
            ({ type }) => type === 'task.moved',
          )
          assert.deepStrictEqual(moved?.payload, {
            to: 'plan',
            needs: [cancelled.id, open.id].sort(),
          })
          assert.include(yield* rowOf(id), {
            state: 'open',
            stage: 'plan',
            runs: 1,
          })
          // The end of a need no longer touches the task.
          yield* succeed(open.id, {})
          assert.deepStrictEqual(yield* backgroundRows, [])
          assert.deepStrictEqual(yield* driftOf(database.owner), [])
        }),
      ),
  )
})

const waitingForLock = (owner: Database['Service']) =>
  owner
    .query(
      `select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
        where not l.granted and a.datname = current_database()`,
    )
    .pipe(Effect.map(([row]) => Number(row?.n)))
