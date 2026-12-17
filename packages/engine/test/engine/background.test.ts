import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import {
  armActions,
  fileActions,
  pauseAfter,
  runAction,
  workStep,
} from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { Database } from '../../src/store/database.ts'
import { withTask } from '../../src/store/with-task.ts'
import { applyProcess, eventsOf, newTask, succeed } from '../helpers/engine.ts'
import { driftOf } from '../helpers/fold.ts'
import { alice, withStore } from '../helpers/store.ts'

// One stage: a task finishes when its one run succeeds.
const solo = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

const arm = (task: string, comment?: string) =>
  armActions({
    task,
    ...(comment === undefined ? {} : { comment }),
    writer: 'person',
    actor: alice,
  })

const rowsOf = Effect.gen(function* () {
  const database = yield* Database
  return yield* database.query(
    `select kind, attempts, failed, extract(epoch from at)::int as at
       from background order by task, kind, key`,
  )
})

const waitingForLock = (owner: Database['Service']) =>
  owner
    .query(
      `select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
        where not l.granted and a.datname = current_database()`,
    )
    .pipe(Effect.map(([row]) => Number(row?.n)))

const stateOf = (task: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [row] = yield* database.query(
      'select state, reason, stage from tasks where id = $1',
      [task],
    )
    return row
  })

// A blocked task whose one need has finished, and an unblock row that fails:
// the walk after the unblock cannot read the definition of the project.
const failingUnblock = (owner: Database['Service']) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(solo)
    const needed = yield* createTask(newTask(project))
    const blocked = yield* createTask(newTask(project, { needs: [needed.id] }))
    yield* succeed(needed.id, {})
    yield* owner.query('revoke select on definitions from nigel_app')
    return blocked.id
  })

it.effect('cleanup waits for an unseen creation to commit or roll back', () =>
  withStore(({ app, owner }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(solo)
      const actions = yield* fileActions
      const root = yield* Effect.acquireDisposable(
        Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'uploads-'))),
      )
      const blobs = localBlobs(root.path)
      const bytes = Uint8Array.of(0, 255, 19)
      for (const commit of [true, false]) {
        const uploadId = commit
          ? 'tsk_01m904g9m0fparxt416r4hcvva'
          : 'tsk_01m904g9m0fparxt416r4hcvvb'
        const digest = yield* blobs.put(uploadId, Stream.succeed(bytes))
        const ready = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const creation = yield* Effect.forkChild(
          app
            .transaction((tx) =>
              Effect.gen(function* () {
                yield* createTask(
                  newTask(project, {
                    files: {
                      uploadId,
                      entries: [{ path: 'clip', size: bytes.length, digest }],
                    },
                  }),
                ).pipe(
                  Effect.provideService(Database, {
                    ...app,
                    transaction: (body) => body(tx),
                  }),
                )
                yield* Deferred.succeed(ready, undefined)
                yield* Deferred.await(finish)
                if (!commit) return yield* Effect.fail('rollback' as const)
              }),
            )
            .pipe(Effect.result),
        )
        yield* Deferred.await(ready)
        // Recovery cannot tell whether the unseen task will commit.
        const cleanup = yield* Effect.forkChild(blobs.recover(actions))
        while (!cleanup.pollUnsafe() && !(yield* waitingForLock(owner)))
          yield* Effect.yieldNow
        yield* Deferred.succeed(finish, undefined)
        assert.equal(
          (yield* Fiber.join(creation))._tag,
          commit ? 'Success' : 'Failure',
        )
        yield* Fiber.join(cleanup)
        const retained = yield* blobs.read(uploadId, digest)
        if (commit) {
          assert.isDefined(retained)
          assert.deepStrictEqual(yield* Stream.runCollect(retained), [bytes])
        } else assert.isUndefined(retained)
      }
    }),
  ),
)

describe('a background action that fails', () => {
  it('pauses 5 s, doubling with each attempt, 10 min at most', () => {
    assert.deepStrictEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(pauseAfter),
      [
        5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000,
        600_000, 600_000,
      ],
    )
  })

  it.effect(
    'is tried again after each pause, and after the eighth attempt the task needs a decision',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const id = yield* failingUnblock(owner)
          const pauses: number[] = []
          for (let attempt = 1; attempt <= 8; attempt++) {
            assert.isTrue(yield* workStep)
            const [row] = yield* rowsOf
            if (attempt === 8) break
            assert.deepInclude(row, { attempts: attempt, failed: false })
            // Not yet: the row waits for its pause.
            const pause =
              Number(row?.at) * 1000 - (yield* Clock.currentTimeMillis)
            pauses.push(pause)
            yield* TestClock.adjust(pause - 1)
            assert.isFalse(yield* workStep)
            yield* TestClock.adjust(1)
          }
          assert.deepStrictEqual(
            pauses,
            [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
          )
          assert.deepInclude((yield* rowsOf)[0], { attempts: 8, failed: true })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-2), [
            {
              type: 'background.failed',
              payload: { kind: 'unblock', attempts: 8, fault: 'DatabaseError' },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'engine_fault' },
            },
          ])
          assert.deepInclude(yield* stateOf(id), {
            state: 'needs_decision',
            reason: 'engine_fault',
          })
          // A failed row is not tried again.
          yield* TestClock.adjust('1 day')
          assert.isFalse(yield* workStep)
        }),
      ),
  )

  it.effect(
    'is armed again by an owner, and the next step runs it and the task goes on',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { owner } = database
          const id = yield* failingUnblock(owner)
          for (let attempt = 1; attempt <= 8; attempt++) {
            yield* workStep
            yield* TestClock.adjust('10 minutes')
          }
          yield* owner.query('grant select on definitions to nigel_app')
          yield* arm(id, 'The grant is back.')
          const armed = (yield* eventsOf(id)).slice(-2)
          assert.deepStrictEqual(armed, [
            { type: 'background.armed', payload: { actions: 1 } },
            { type: 'comment.added', payload: { text: 'The grant is back.' } },
          ])
          assert.deepInclude(yield* stateOf(id), {
            state: 'blocked',
            reason: null,
          })
          assert.deepInclude((yield* rowsOf)[0], { attempts: 0, failed: false })
          assert.isTrue(yield* workStep)
          const types = (yield* eventsOf(id)).map(({ type }) => type)
          assert.deepStrictEqual(types.slice(-3), [
            'task.unblocked',
            'stage.entered',
            'run.queued',
          ])
          // No stage ran a second time.
          assert.strictEqual(
            types.filter((type) => type === 'run.queued').length,
            1,
          )
          assert.deepInclude(yield* stateOf(id), {
            state: 'open',
            stage: 'plan',
          })
          assert.deepStrictEqual(yield* rowsOf, [])
          assert.deepStrictEqual(yield* driftOf(owner), [])
        }),
      ),
  )

  // Why: a second worker can take the same row before the first one counts
  // its failure, and run it after the row waits for its pause or failed for
  // good.
  it.effect(
    'is not run by a worker that took it before it waits or failed',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(solo)
          const needed = yield* createTask(newTask(project))
          const { id } = yield* createTask(
            newTask(project, { needs: [needed.id] }),
          )
          yield* succeed(needed.id, {})
          yield* owner.query('revoke select on definitions from nigel_app')
          const action = { task: id, kind: 'unblock', key: needed.id } as const
          yield* workStep
          assert.isFalse(yield* runAction(action))
          assert.deepInclude((yield* rowsOf)[0], { attempts: 1, failed: false })
          // A worker that took the row before the first failure comes back
          // after the pause: the row is due, and that attempt was counted.
          yield* TestClock.adjust('5 seconds')
          assert.isFalse(yield* runAction({ ...action, attempts: 0 }))
          assert.deepInclude((yield* rowsOf)[0], { attempts: 1, failed: false })
          // Attempts that are undefined are no attempts, as when they are
          // left out: the row is due, and the action runs and fails again.
          const fault = yield* Effect.flip(
            runAction({ ...action, attempts: undefined }),
          )
          assert.strictEqual(fault._tag, 'DatabaseError')
          for (let attempt = 2; attempt <= 8; attempt++) {
            yield* TestClock.adjust('10 minutes')
            yield* workStep
          }
          assert.isFalse(yield* runAction(action))
          assert.deepInclude((yield* rowsOf)[0], { attempts: 8, failed: true })
        }),
      ),
  )

  // Why: two workers can take the same row, and both attempts can fail
  // before either is counted. The row then still waits for its pause.
  it.effect('counts one failure when two workers ran the same attempt', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const id = yield* failingUnblock(owner)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* Effect.forkChild(
          withTask(id, () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Deferred.await(release)
            }),
          ),
        )
        yield* Deferred.await(held)
        const workers = [
          yield* Effect.forkChild(workStep),
          yield* Effect.forkChild(workStep),
        ]
        while ((yield* waitingForLock(owner)) < 2) yield* Effect.yieldNow
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        for (const worker of workers) yield* Fiber.join(worker)
        assert.deepStrictEqual(yield* rowsOf, [
          { kind: 'unblock', attempts: 1, failed: false, at: 5 },
        ])
      }),
    ),
  )

  // Why: an unblock action does nothing to a task that is not blocked, so
  // its failure stops no such task and ends none of its runs.
  it.effect('leaves a task that is not blocked as it is', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const needed = yield* createTask(newTask(project))
        const { id } = yield* createTask(newTask(project))
        yield* owner.query(
          `insert into background (task, kind, key, at)
           values ($1, 'unblock', $2, to_timestamp(0))`,
          [id, needed.id],
        )
        yield* owner.query('revoke delete on background from nigel_app')
        for (let attempt = 1; attempt <= 8; attempt++) {
          yield* workStep
          yield* TestClock.adjust('10 minutes')
        }
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(events.at(-1), {
          type: 'background.failed',
          payload: { kind: 'unblock', attempts: 8, fault: 'DatabaseError' },
        })
        assert.deepInclude(yield* stateOf(id), {
          state: 'open',
          reason: null,
          stage: 'plan',
        })
        const [run] = yield* owner.query(
          'select state from runs where task = $1',
          [id],
        )
        assert.strictEqual(run?.state, 'queued')
      }),
    ),
  )

  it.effect('cannot be armed when the task was cancelled', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const id = yield* failingUnblock(owner)
        for (let attempt = 1; attempt <= 8; attempt++) {
          yield* workStep
          yield* TestClock.adjust('10 minutes')
        }
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        const refusal = yield* Effect.flip(arm(id))
        assert.instanceOf(refusal, TaskRefusedError)
        assert.strictEqual((refusal as TaskRefusedError).input, 'state')
        assert.strictEqual((yield* eventsOf(id)).at(-1)?.type, 'task.cancelled')
        assert.deepInclude((yield* rowsOf)[0], { failed: true })
      }),
    ),
  )

  it.effect('cannot be armed when the task has no failed action', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(solo)
        const { id } = yield* createTask(newTask(project))
        const refusal = yield* Effect.flip(arm(id))
        assert.instanceOf(refusal, TaskRefusedError)
        assert.strictEqual((refusal as TaskRefusedError).input, 'state')
        assert.deepStrictEqual(
          (yield* eventsOf(id)).map(({ type }) => type),
          ['task.created', 'stage.entered', 'run.queued'],
        )
      }),
    ),
  )
})
