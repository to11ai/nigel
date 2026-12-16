import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { startControl } from '../../src/local/control.ts'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import {
  applyProcess,
  claimOf,
  newTask,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// Wait for the three checks to finish their database work before advancing time.
const control = Effect.gen(function* () {
  const scheduler = yield* Clock.Clock
  const sleeping = yield* Queue.unbounded<void>()
  const initialized = yield* Deferred.make<void>()
  const lines: string[] = []
  yield* startControl(initialized, (line) => lines.push(line)).pipe(
    Effect.provideService(Clock.Clock, {
      ...scheduler,
      sleep: (duration) =>
        Duration.isZero(duration)
          ? scheduler.sleep(duration)
          : Queue.offer(sleeping, undefined).pipe(
              Effect.andThen(scheduler.sleep(duration)),
            ),
    }),
  )
  return { initialized, lines, round: Queue.takeN(sleeping, 3) }
})

it.effect(
  'after sleep, expires gates and retains ended tasks but gives a live run its grace',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const gate = yield* createTask(newTask(project))
        yield* succeed(gate.id, { plan: 'Add a health check.' })
        const ended = yield* createTask(newTask(project))
        yield* cancelTask({ task: ended.id, writer: 'person', actor: alice })
        const live = yield* createTask(newTask(project))
        yield* claimOf(live.id)

        // The database clock advances during sleep, without running missed ticks.
        const time = yield* TestClock.make()
        const clock = yield* TransactionClock
        const { initialized, round, lines } = yield* control.pipe(
          Effect.provideService(TransactionClock, {
            time: (tx) =>
              Effect.provideService(clock.time(tx), Clock.Clock, time),
          }),
        )
        const checked = app
          .query('select checked_at from lease_check')
          .pipe(
            Effect.map(([row]) => (row?.checked_at as Date | null)?.getTime()),
          )
        yield* TestClock.adjust('10 seconds')
        assert.isUndefined(yield* checked)
        yield* Deferred.succeed(initialized, undefined)
        yield* round
        yield* time.adjust('91 days')
        yield* TestClock.adjust(4999)
        assert.strictEqual(yield* checked, 0)
        yield* TestClock.adjust(1)
        yield* round
        assert.strictEqual(yield* checked, 91 * 86400000)
        assert.include(yield* typesOf(gate.id), 'gate.expired')
        assert.include(yield* typesOf(ended.id), 'retention.applied')
        assert.notInclude(yield* typesOf(live.id), 'run.lease_expired')
        for (let tick = 1; tick <= 12; tick++) {
          yield* time.adjust(5000)
          yield* TestClock.adjust(5000)
          yield* round
        }
        assert.include(yield* typesOf(live.id), 'run.lease_expired')
        assert.deepStrictEqual(lines, [])
      }),
    ),
)

it.effect(
  'retries persistent faults independently and joins outstanding work on close',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`)
        const need = yield* createTask(newTask(project))
        const blocked = yield* createTask(
          newTask(project, { needs: [need.id] }),
        )
        yield* succeed(need.id, {})
        let attempts = 0
        let stopped = false
        const database = Database.of({
          ...app,
          query: () =>
            Effect.suspend(() => {
              attempts++
              if (attempts < 3)
                return Effect.fail(
                  new DatabaseError({ message: 'private', cause: 'private' }),
                )
              if (attempts === 3) return Effect.succeed([])
              return Effect.never.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    stopped = true
                  }),
                ),
              )
            }),
        })
        yield* owner.query('revoke select on lease_check from nigel_app')
        const output = yield* Effect.scoped(
          Effect.gen(function* () {
            const { initialized, round, lines } = yield* Effect.provideService(
              control,
              Database,
              database,
            )
            yield* Deferred.succeed(initialized, undefined)
            yield* round
            assert.include(yield* typesOf(blocked.id), 'task.unblocked')
            assert.sameMembers(lines, [
              'Lease check failed. Retrying.',
              'Retention failed. Retrying.',
            ])
            yield* TestClock.adjust(5000)
            yield* round
            assert.strictEqual(attempts, 2)
            assert.lengthOf(lines, 2)
            yield* owner.query('grant select on lease_check to nigel_app')
            yield* TestClock.adjust(5000)
            yield* round
            assert.sameMembers(lines.slice(2), [
              'Lease check recovered.',
              'Retention recovered.',
            ])
            yield* TestClock.adjust(5000)
            assert.strictEqual(attempts, 4)
            return lines
          }),
        )
        assert.isTrue(stopped)
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(attempts, 4)
        assert.lengthOf(output, 4)
      }),
    ),
)
