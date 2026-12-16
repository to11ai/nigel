import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { startControl } from '../../src/local/control.ts'
import {
  memoryTranscripts,
  TranscriptError,
  Transcripts,
} from '../../src/runner/transcripts.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { applyRetention } from '../../src/store/retention.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import {
  deletedTranscripts,
  type TranscriptAttempt,
  transcriptDeleted,
} from '../../src/store/transcripts.ts'
import {
  applyProcess,
  chain,
  claimOf,
  newTask,
  queuedRun,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// Wait for each check to finish its database work before advancing time.
const control = Effect.fnUntraced(function* (
  objects: Transcripts['Service'] = memoryTranscripts(),
) {
  const scheduler = yield* Clock.Clock
  const sleeping = yield* Queue.unbounded<void>()
  const initialized = yield* Deferred.make<void>()
  const lines: string[] = []
  yield* startControl(initialized, (line) => lines.push(line)).pipe(
    Effect.provideService(Transcripts, objects),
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
  return { initialized, lines, round: Queue.takeN(sleeping, 4) }
})

it.effect(
  'removal waits for release and survives a crash before the mark',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const { run, attempt } = yield* claimOf(id)
        const held = { run, attempt }
        const objects = memoryTranscripts()
        yield* objects.put(held, Stream.empty)
        const spec = (yield* readThread(app, id)).find(
          (e) => e.type === 'run.spec',
        )
        yield* removePayload(id, spec?.cursor ?? '', 'Private.', alice)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const removed = yield* Deferred.make<void>()
            const { initialized, round } = yield* control({
              ...objects,
              delete: (address) =>
                objects
                  .delete(address)
                  .pipe(
                    Effect.andThen(Deferred.succeed(removed, undefined)),
                    Effect.andThen(Effect.never),
                  ),
            })
            yield* Deferred.succeed(initialized, undefined)
            yield* round
            assert.deepStrictEqual(yield* objects.list(), [held])
            assert.deepStrictEqual(yield* deletedTranscripts([held]), [])
            yield* giveBack({ ...held, activeMs: 0 })
            yield* TestClock.adjust(5000)
            yield* Deferred.await(removed)
          }),
        )
        assert.deepStrictEqual(yield* objects.list(), [])
        assert.deepStrictEqual(yield* deletedTranscripts([held]), [])
        const { initialized, round } = yield* control(objects)
        yield* Deferred.succeed(initialized, undefined)
        yield* round
        assert.deepStrictEqual(yield* deletedTranscripts([held]), [held])
      }),
    ),
)

for (const pending of ['held', 'termination', 'both', 'cleanup'] as const) {
  it.effect(
    `protects only held or termination-pending objects in both cleanup paths: ${pending}`,
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const { run, attempt } = yield* claimOf(id)
          const address = { run, attempt }
          const spec = (yield* readThread(app, id)).find(
            (e) => e.type === 'run.spec',
          )
          yield* removePayload(id, spec?.cursor ?? '', 'Private.', alice)
          if (pending !== 'held')
            yield* giveBack({ ...address, activeMs: 0, pending })
          const before = yield* outstandingExecutions
          assert.lengthOf(before, 1)
          const objects = memoryTranscripts()
          for (const late of [false, true]) {
            if (late) yield* transcriptDeleted(run, attempt)
            yield* objects.put(address, Stream.empty)
            yield* Effect.scoped(
              Effect.gen(function* () {
                const { initialized, round } = yield* control(objects)
                yield* Deferred.succeed(initialized, undefined)
                yield* round
              }),
            )
            assert.deepStrictEqual(
              yield* objects.list(),
              pending === 'cleanup' ? [] : [address],
            )
            assert.deepStrictEqual(
              yield* deletedTranscripts([address]),
              late || pending === 'cleanup' ? [address] : [],
            )
            assert.deepStrictEqual(yield* outstandingExecutions, before)
          }
        }),
      ),
  )
}

it.effect(
  'retries a failed deletion without delaying other expired transcripts',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const objects = memoryTranscripts()
        const attempts: TranscriptAttempt[] = []
        for (const title of ['Plan', 'Build', 'Review']) {
          const { id } = yield* createTask(newTask(project, { title }))
          const address = { run: yield* queuedRun(id), attempt: 1 }
          yield* objects.put(address, Stream.empty)
          attempts.push(address)
          yield* succeed(id, { plan: 'Check the port.' })
          yield* cancelTask({ task: id, writer: 'person', actor: alice })
        }
        yield* TestClock.adjust('91 days')
        yield* applyRetention()
        attempts.sort((a, b) => a.run.localeCompare(b.run))
        let failures = 0
        const { initialized, round, lines } = yield* control({
          ...objects,
          delete: (address) => {
            if (address.run === attempts[0]?.run && failures++ < 2)
              return Effect.fail(new TranscriptError({ cause: 'private' }))
            return objects.delete(address)
          },
        })
        yield* Deferred.succeed(initialized, undefined)
        yield* round
        assert.deepStrictEqual(yield* objects.list(), [attempts[0]])
        assert.deepStrictEqual(
          yield* deletedTranscripts(attempts),
          attempts.slice(1),
        )
        yield* TestClock.adjust(5000)
        yield* round
        assert.strictEqual(failures, 2)
        assert.deepStrictEqual(lines, ['Transcript cleanup failed. Retrying.'])
        yield* TestClock.adjust(5000)
        yield* round
        assert.deepStrictEqual(yield* deletedTranscripts(attempts), attempts)
        assert.deepStrictEqual(lines.slice(1), [
          'Transcript cleanup recovered.',
        ])
      }),
    ),
)

it.effect(
  'retries the startup sweep until listing and late deletion both succeed',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const { run } = yield* claimOf(id)
        const late = { run, attempt: 1 }
        const ordinary = { run, attempt: 2 }
        yield* giveBack({ ...late, activeMs: 0 })
        yield* claimOf(id)
        yield* giveBack({ ...ordinary, activeMs: 0 })
        const spec = (yield* readThread(app, id)).find(
          (e) => e.type === 'run.spec',
        )
        yield* removePayload(id, spec?.cursor ?? '', 'Private.', alice)
        yield* transcriptDeleted(run, 1)
        const objects = memoryTranscripts()
        yield* objects.put(late, Stream.empty)
        yield* objects.put(ordinary, Stream.empty)
        let listings = 0
        const failure = Effect.fail(new TranscriptError({ cause: 'private' }))
        const { initialized, round, lines } = yield* control({
          ...objects,
          list: () => (++listings === 1 ? failure : objects.list()),
          delete: (address) =>
            address.attempt === 1 && listings === 2
              ? failure
              : objects.delete(address),
        })
        yield* Deferred.succeed(initialized, undefined)
        yield* round
        assert.deepStrictEqual(yield* objects.list(), [late])
        assert.deepStrictEqual(yield* deletedTranscripts([ordinary]), [
          ordinary,
        ])
        yield* TestClock.adjust(5000)
        yield* round
        assert.deepStrictEqual(yield* objects.list(), [late])
        assert.deepStrictEqual(lines, ['Transcript cleanup failed. Retrying.'])
        yield* TestClock.adjust(5000)
        yield* round
        assert.deepStrictEqual(yield* objects.list(), [])
        yield* TestClock.adjust(5000)
        yield* round
        assert.strictEqual(listings, 3)
        assert.deepStrictEqual(lines.slice(1), [
          'Transcript cleanup recovered.',
        ])
      }),
    ),
)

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
        const { initialized, round, lines } = yield* control().pipe(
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
          query: (sql, values) =>
            !sql.includes('from projects')
              ? app.query(sql, values)
              : Effect.suspend(() => {
                  attempts++
                  if (attempts < 3)
                    return Effect.fail(
                      new DatabaseError({
                        message: 'private',
                        cause: 'private',
                      }),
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
              control(),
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
