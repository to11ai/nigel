import { assert, it } from '@effect/vitest'
import { DateTime, Effect, Fiber, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { reinspectExecution } from '../../src/runner/recovery.ts'
import { Admission } from '../../src/runs/admission.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import {
  acceptExecutionRisk,
  inspectExecution,
  RecoveryOwner,
} from '../../src/runs/recovery.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { observeTimers } from '../helpers/clock.ts'
import {
  claimOf,
  createProjectAndTask,
  eventsOf,
  newTask,
} from '../helpers/engine.ts'
import { claim, runner } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const lost = Effect.gen(function* () {
  const { task } = yield* createProjectAndTask
  const first = yield* claimOf(task)
  yield* giveBack({ ...first, activeMs: 0, pending: 'both' })
  return { task, run: first.run, attempt: first.attempt }
})

it.effect(
  'a fresh controller sees no gap across lost hold and resolution commits',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimOf(task)
        const other = yield* createTask(newTask(project))
        const gone = runnerGone(runner.runner)
        const resolve = inspectExecution({
          run,
          attempt,
          evidence: 'verified_stop',
        })
        const lostReply = Effect.fail(
          new NoAnswerError({ message: 'lost connection', cause: null }),
        )
        const restart = claim().pipe(Effect.provide(Admission.layer))
        for (const [change, committed, held] of [
          [gone, false, true],
          [gone, true, false],
          [resolve, false, false],
        ] as const) {
          const failed = yield* Effect.flip(
            change.pipe(
              Effect.provideService(Database, {
                ...app,
                transaction: (body) =>
                  committed
                    ? app.transaction(body).pipe(Effect.andThen(lostReply))
                    : app.transaction((tx) =>
                        body(tx).pipe(Effect.andThen(lostReply)),
                      ),
              }),
            ),
          )
          assert.instanceOf(failed, NoAnswerError)
          assert.deepInclude((yield* outstandingExecutions)[0], {
            run,
            attempt,
            held,
            terminationPending: true,
          })
          assert.isUndefined(yield* restart)
        }
        yield* cancelTask({ task: other.id, actor: alice, writer: 'person' })
        yield* resolve
        assert.deepInclude(yield* restart, { run, attempt: 2 })
      }),
    ),
)

it.effect(
  'the last local inspection asks a person and keeps dispatch closed',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        const check = inspectExecution({ ...first, evidence: 'groups_absent' })
        assert.deepStrictEqual(yield* check, { retryAfterMs: 5000 })
        yield* TestClock.adjust(4999)
        assert.deepStrictEqual(yield* check, { retryAfterMs: 1 })
        yield* TestClock.adjust(1)
        const answer = yield* check
        assert.containsAllKeys(answer, ['cursor'])
        yield* TestClock.adjust('1 day')
        assert.deepStrictEqual(yield* check, answer)
        assert.isUndefined(yield* claim())
        assert.isTrue((yield* outstandingExecutions)[0]?.terminationPending)
        const history = (yield* eventsOf(first.task)).filter(
          (e) => e.type === 'execution.inspected',
        )
        assert.lengthOf(history, 2)
        assert.deepStrictEqual(history.at(-1)?.payload, {
          scope: 'machine',
          evidence: 'groups_absent',
          risk: 'detached_work',
          outcome: 'needs_person',
        })
      }),
    ),
)

it.effect(
  'a supplied actor cannot authorize a decision or choose its author',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        const check = inspectExecution({ ...first, evidence: 'unknown' })
        yield* check
        yield* TestClock.adjust(5000)
        const { cursor } = yield* check
        if (!cursor) return assert.fail('expected escalation')
        const supplied = {
          ...first,
          cursor,
          note: 'Checked.',
          actor: { kind: 'user', id: 'bob' } as const,
        }
        const decide = acceptExecutionRisk(supplied)
        assert.deepInclude(yield* Effect.flip(decide), { input: 'actor' })
        assert.deepInclude(
          yield* Effect.flip(
            decide.pipe(
              Effect.provideService(RecoveryOwner, {
                kind: 'agent',
                id: 'bob',
              }),
            ),
          ),
          { input: 'actor' },
        )
        assert.isUndefined(yield* claim())
        const receipt = yield* decide.pipe(
          Effect.provideService(RecoveryOwner, alice),
        )
        const event = (yield* readThread(yield* Database, first.task)).at(-1)
        if (!event) return assert.fail('Expected a decision')
        assert.deepStrictEqual(receipt, {
          cursor: event.cursor,
          head: { task: first.task, cursor: event.cursor, hash: event.hash },
        })
        assert.deepStrictEqual(event?.actor, alice)
      }),
    ),
)

it.effect(
  'an occupied group during the retry delay survives a failed probe at the original deadline',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        const check = inspectExecution({ ...first, evidence: 'unknown' })
        yield* check
        yield* TestClock.adjust(4000)
        assert.deepStrictEqual(
          yield* inspectExecution({ ...first, evidence: 'occupied' }),
          { retryAfterMs: 1000 },
        )
        yield* TestClock.adjust(1000)
        const { cursor } = yield* check
        if (!cursor) return assert.fail('expected escalation')
        assert.isFalse(
          yield* acceptExecutionRisk({
            ...first,
            cursor,
            note: 'Checked.',
          }).pipe(Effect.provideService(RecoveryOwner, alice)),
        )
        assert.isUndefined(yield* claim())
      }),
    ),
)

it.effect(
  'removing an inspection and its removal keeps the deadline and occupancy',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        yield* inspectExecution({ ...first, evidence: 'occupied' })
        const db = yield* Database
        const removeLast = Effect.fnUntraced(function* (reason: string) {
          const event = (yield* readThread(db, first.task)).at(-1)
          if (!event) return assert.fail('expected a thread event')
          assert.isTrue(
            (yield* removePayload(first.task, event.cursor, reason, alice))
              .removed,
          )
        })
        yield* removeLast('Private reason for removal.')
        yield* removeLast('Remove the reason.')
        yield* TestClock.adjust(4999)
        const check = inspectExecution({ ...first, evidence: 'unknown' })
        assert.deepStrictEqual(yield* check, { retryAfterMs: 1 })
        yield* TestClock.adjust(1)
        const { cursor } = yield* check
        if (!cursor) return assert.fail('expected escalation')
        yield* removeLast('Remove the escalation.')
        assert.deepStrictEqual(yield* check, { cursor })
        assert.isFalse(
          yield* acceptExecutionRisk({
            ...first,
            cursor,
            note: 'Checked.',
          }).pipe(Effect.provideService(RecoveryOwner, alice)),
        )
        assert.isUndefined(yield* claim())
        const history = yield* readThread(db, first.task)
        assert.notInclude(
          JSON.stringify(history),
          'Private reason for removal.',
        )
        assert.hasAllKeys(
          history.find((e) => e.cursor === cursor)?.payload as object,
          ['removed'],
        )
      }),
    ),
)

it.effect.each(['proof', 'person'] as const)(
  '%s wins the race to release one hold',
  (winner) =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        const check = inspectExecution({ ...first, evidence: 'unknown' })
        yield* check
        yield* TestClock.adjust(5000)
        const answer = yield* check
        if (!answer.cursor) return assert.fail('expected escalation')
        const accept = acceptExecutionRisk({
          ...first,
          cursor: answer.cursor,
          note: 'Checked the machine console.',
        }).pipe(Effect.provideService(RecoveryOwner, alice))
        const proof = inspectExecution({ ...first, evidence: 'verified_stop' })
        if (winner === 'person') {
          assert.containsAllKeys(yield* accept, ['cursor', 'head'])
          assert.deepStrictEqual(yield* proof, { stale: true })
        } else {
          assert.deepStrictEqual(yield* proof, { verified: true })
        }
        assert.isFalse(yield* accept)
        assert.deepInclude((yield* outstandingExecutions)[0], {
          terminationPending: false,
          cleanupPending: true,
        })
        const history = yield* eventsOf(first.task)
        assert.deepStrictEqual(
          history.at(-1),
          winner === 'person'
            ? {
                type: 'execution.risk_accepted',
                payload: {
                  scope: 'machine',
                  inspection: answer.cursor,
                  risk: 'may_still_act',
                  note: 'Checked the machine console.',
                },
              }
            : {
                type: 'execution.inspected',
                payload: {
                  scope: 'machine',
                  evidence: 'verified_stop',
                  risk: 'none',
                  outcome: 'verified',
                },
              },
        )
        assert.equal((yield* claim())?.attempt, 2)
        assert.isFalse(yield* accept)
        assert.equal(
          (yield* Effect.flip(giveBack({ ...first, activeMs: 1 })))._tag,
          'AttemptRefusedError',
        )
      }),
    ),
)

it.effect(
  'an early wake waits for the database deadline before the one retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        let reads = 0
        const probes: number[] = []
        let databaseMs = 0
        const { provide, starts } = yield* observeTimers((ms) => ms < 15000)
        const worker = yield* Effect.forkChild(
          reinspectExecution(
            first,
            Effect.sync(() => {
              probes.push(databaseMs)
              return { groups: 'unknown', coverage: 'group_only' } as const
            }),
          ).pipe(
            provide,
            Effect.provideService(TransactionClock, {
              time: () =>
                Effect.sync(() => {
                  reads++
                  databaseMs = reads === 1 ? 0 : reads === 2 ? 4999 : 5000
                  return DateTime.makeUnsafe(databaseMs)
                }),
            }),
          ),
        )
        assert.equal(yield* Queue.take(starts), 5000)
        yield* TestClock.adjust(4999)
        assert.equal(reads, 1)
        yield* TestClock.adjust(1)
        assert.equal(yield* Queue.take(starts), 1)
        assert.deepStrictEqual(probes, [0])
        yield* TestClock.adjust(1)
        assert.isDefined((yield* Fiber.join(worker)).cursor)
        assert.deepStrictEqual(probes, [0, 5000])
        assert.isUndefined(yield* claim())
      }),
    ),
)

it.effect(
  'a stalled provider gets one retry and cannot prove termination',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* lost
        const { provide, starts } = yield* observeTimers((ms) => ms > 0)
        let probes = 0
        const worker = yield* Effect.forkChild(
          reinspectExecution(
            first,
            Effect.gen(function* () {
              probes++
              return yield* Effect.never
            }),
          ).pipe(provide),
        )
        assert.equal(yield* Queue.take(starts), 15000)
        yield* TestClock.adjust(14999)
        assert.equal(probes, 1)
        yield* TestClock.adjust(1)
        assert.equal(yield* Queue.take(starts), 5000)
        yield* TestClock.adjust(4999)
        assert.equal(probes, 1)
        yield* TestClock.adjust(1)
        assert.equal(yield* Queue.take(starts), 15000)
        yield* TestClock.adjust(14999)
        assert.equal(probes, 2)
        assert.isUndefined(worker.pollUnsafe())
        yield* TestClock.adjust(1)
        assert.isDefined((yield* Fiber.join(worker)).cursor)
        assert.equal(probes, 2)
        assert.isUndefined(yield* claim())
      }),
    ),
)

it.effect('new evidence invalidates a decision even after cancellation', () =>
  withStore(() =>
    Effect.gen(function* () {
      const first = yield* lost
      yield* cancelTask({ task: first.task, actor: alice, writer: 'person' })
      const check = inspectExecution({ ...first, evidence: 'unknown' })
      yield* check
      yield* TestClock.adjust(5000)
      const initial = yield* check
      const occupied = yield* reinspectExecution(
        first,
        Effect.succeed({ groups: 'occupied', coverage: 'group_only' }),
      )
      const absent = reinspectExecution(
        first,
        Effect.succeed({ groups: 'absent', coverage: 'group_only' }),
      )
      if (!initial.cursor || !occupied.cursor)
        return assert.fail('expected escalation')
      const decide = (cursor: string) =>
        acceptExecutionRisk({
          ...first,
          cursor,
          note: 'Checked the machine.',
        }).pipe(Effect.provideService(RecoveryOwner, alice))
      assert.isFalse(yield* decide(occupied.cursor))
      const missing = yield* check
      if (!missing.cursor) return assert.fail('expected a hold')
      assert.isFalse(yield* decide(missing.cursor))
      const latest = yield* absent
      if (!latest.cursor) return assert.fail('expected detached risk')
      assert.isFalse(yield* decide(initial.cursor))
      const replies = yield* Effect.all(
        [decide(latest.cursor), decide(latest.cursor)],
        { concurrency: 2 },
      )
      assert.deepStrictEqual(replies.map(Boolean).sort(), [false, true])
      assert.isUndefined(yield* claim())
    }),
  ),
)

it.effect('complete coverage releases only the matching termination hold', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const first = yield* claimOf(task)
      yield* giveBack({ ...first, activeMs: 0, pending: 'termination' })
      const proof = reinspectExecution(
        first,
        Effect.succeed({ groups: 'absent', coverage: 'complete' }),
      )
      assert.deepStrictEqual(yield* proof, { verified: true })
      assert.isEmpty(yield* outstandingExecutions)
      const next = yield* claimOf(task)
      yield* giveBack({ ...next, activeMs: 0, pending: 'termination' })
      assert.deepStrictEqual(yield* proof, { stale: true })
      assert.isUndefined(yield* claim())
    }),
  ),
)
