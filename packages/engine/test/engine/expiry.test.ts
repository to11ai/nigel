import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate } from '../../src/engine/answer.ts'
import { armActions, runAction, workStep } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { Database } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  approve,
  eventsOf,
  newTask,
  readOpenGate,
  reject,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = { plan: 'Add GET /health.' }

// A task of the fixture that waits at plan_approval, inside the loop
// `planning`, after its first plan. The gate times out after 72 h.
const waitingTask = Effect.gen(function* () {
  const { project } = yield* applyFiles(yield* fixtureFiles)
  const { id } = yield* createTask(newTask(project))
  yield* succeed(id, plan)
  return id
})

// A process whose approval stands at the top, outside every loop, with the
// default timeout of 7 d.
const topLevel = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    gate:
      needs: plan
      approval: { who: approver }
    implement:
      needs: gate
      agent: builder
      prompt: Implement the plan.
`

const stateOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage from tasks where id = $1',
      [task],
    )
    return row
  })

const gatesOf = (task: string) =>
  Effect.gen(function* () {
    return yield* (yield* Database).query(
      'select gate, entry, state from gates where task = $1 order by entry',
      [task],
    )
  })

const timersOf = (task: string) =>
  Effect.gen(function* () {
    return yield* (yield* Database).query(
      `select key, attempts, failed from background
        where task = $1 and kind = 'expire' order by key`,
      [task],
    )
  })

// Runs the steps of a worker until no row is due.
const work = Effect.gen(function* () {
  while (yield* workStep) {
    // Each step runs one row.
  }
})

describe('a gate that nobody answers', () => {
  it.effect(
    'is expired by a worker after its timeout and not before, and the task needs a decision without a verdict or a new round',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const before = (yield* eventsOf(id)).length
          yield* TestClock.adjust('72 hours')
          yield* TestClock.adjust(-1)
          // Not before the deadline: 1 ms is missing.
          assert.isFalse(yield* workStep)
          assert.strictEqual((yield* eventsOf(id)).length, before)
          yield* TestClock.adjust(1)
          assert.isTrue(yield* workStep)
          assert.deepStrictEqual((yield* eventsOf(id)).slice(before), [
            {
              type: 'gate.expired',
              payload: { gate: 'plan_approval', entry: 1, reason: 'timeout' },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'gate_expired', stage: 'plan_approval' },
            },
          ])
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'needs_decision',
            reason: 'gate_expired',
            stage: 'plan_approval',
          })
          assert.deepStrictEqual(yield* gatesOf(id), [
            { gate: 'plan_approval', entry: 1, state: 'expired' },
          ])
          assert.deepStrictEqual(yield* timersOf(id), [])
          // The engine wrote it, with the default trust level.
          const [expired] = (yield* readThread(yield* Database, id)).filter(
            ({ type }) => type === 'gate.expired',
          )
          assert.strictEqual(expired?.actor.kind, 'engine')
          assert.strictEqual(expired?.trust, 'external')
          // The fold gives the gate and the task.
          const folded = yield* foldTask(yield* Database, id)
          assert.deepInclude(folded.gates['plan_approval:1'] ?? {}, {
            state: 'expired',
          })
          assert.strictEqual(folded.state, 'needs_decision')
          assert.strictEqual(folded.reason, 'gate_expired')
          assert.isFalse(yield* workStep)
        }),
      ),
  )

  it.effect('at the top of the process also needs a decision', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(topLevel)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        yield* TestClock.adjust('7 days')
        yield* work
        assert.deepStrictEqual((yield* typesOf(id)).slice(-2), [
          'gate.expired',
          'task.needs_decision',
        ])
        assert.deepStrictEqual(yield* stateOf(id), {
          state: 'needs_decision',
          reason: 'gate_expired',
          stage: 'gate',
        })
      }),
    ),
  )

  it.effect(
    'leaves task.results.<gate> as the answer of the entry before',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          yield* reject(id, 'plan_approval', 'Too broad.')
          yield* succeed(id, plan)
          yield* TestClock.adjust('72 hours')
          yield* work
          assert.deepStrictEqual(yield* gatesOf(id), [
            { gate: 'plan_approval', entry: 1, state: 'rejected' },
            { gate: 'plan_approval', entry: 2, state: 'expired' },
          ])
          const [row] = yield* (yield* Database).query(
            'select results from tasks where id = $1',
            [id],
          )
          const rejected = { approved: false, rejected: true }
          assert.deepStrictEqual(
            (row?.results as Record<string, unknown> | undefined)
              ?.plan_approval,
            rejected,
          )
          const folded = yield* foldTask(yield* Database, id)
          assert.deepStrictEqual(folded.results.plan_approval, rejected)
          // Round 2 is the last that started.
          const rounds = (yield* eventsOf(id)).filter(
            ({ type }) => type === 'loop.round_started',
          )
          assert.strictEqual(rounds.length, 2)
        }),
      ),
  )

  it.effect(
    'carries the refusals of its gate and entry, and their rows end with it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const bob: Actor = { kind: 'user', id: 'bob', name: 'bob' }
          const id = yield* waitingTask
          for (const actor of [bob, alice, bob]) {
            yield* decideGate({
              task: id,
              gate: 'plan_approval',
              decision: 'approved',
              writer: 'person',
              actor,
              board: 'api',
              shown: 'client',
            })
          }
          yield* TestClock.adjust('72 hours')
          yield* work
          const [expired] = (yield* eventsOf(id)).filter(
            ({ type }) => type === 'gate.expired',
          )
          assert.deepStrictEqual(expired?.payload, {
            gate: 'plan_approval',
            entry: 1,
            reason: 'timeout',
            refusals: [
              { actor: alice, count: 1 },
              { actor: bob, count: 2 },
            ],
          })
          assert.deepStrictEqual(
            yield* (yield* Database).query(
              'select count(*)::int as n from refusals where task = $1',
              [id],
            ),
            [{ n: 0 }],
          )
        }),
      ),
  )

  it.effect('refuses a decision after the expiry with not_open', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingTask
        const { digest } = yield* readOpenGate(id, 'plan_approval')
        yield* TestClock.adjust('72 hours')
        yield* work
        assert.deepStrictEqual(
          yield* decideGate({
            task: id,
            gate: 'plan_approval',
            decision: 'approved',
            digest,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          }),
          { refused: 'not_open' },
        )
        assert.deepStrictEqual(yield* gatesOf(id), [
          { gate: 'plan_approval', entry: 1, state: 'expired' },
        ])
      }),
    ),
  )
})

describe('the timer of a gate', () => {
  it.effect(
    'does nothing when its gate is no longer open, and nothing when it runs twice',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          yield* approve(id, 'plan_approval')
          // A timer that the answer did not take away, as when a worker
          // read the row before the answer deleted it.
          yield* owner.query(
            `insert into background (task, kind, key, at)
             values ($1, 'expire', 'plan_approval:1', to_timestamp(0))`,
            [id],
          )
          const before = yield* eventsOf(id)
          const action = {
            task: id,
            kind: 'expire',
            key: 'plan_approval:1',
          } as const
          assert.isTrue(yield* runAction(action))
          assert.isFalse(yield* runAction(action))
          assert.deepStrictEqual(yield* eventsOf(id), before)
          assert.deepStrictEqual(yield* timersOf(id), [])
          assert.deepStrictEqual(yield* gatesOf(id), [
            { gate: 'plan_approval', entry: 1, state: 'approved' },
          ])
        }),
      ),
  )

  it.effect(
    'that a removal made due expires the gate before its deadline with the reason subject_removed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const ended = (yield* readThread(yield* Database, id)).find(
            ({ type }) => type === 'run.ended',
          )
          yield* removePayload(id, ended?.cursor ?? '', 'A secret leaked.', {
            kind: 'user',
            id: 'bob',
          })
          assert.isTrue(yield* workStep)
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-2), [
            {
              type: 'gate.expired',
              payload: {
                gate: 'plan_approval',
                entry: 1,
                reason: 'subject_removed',
              },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'gate_expired', stage: 'plan_approval' },
            },
          ])
        }),
      ),
  )

  it.effect('that runs twice appends nothing the second time', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingTask
        yield* TestClock.adjust('72 hours')
        const action = {
          task: id,
          kind: 'expire',
          key: 'plan_approval:1',
        } as const
        assert.isTrue(yield* runAction(action))
        const after = yield* eventsOf(id)
        assert.isFalse(yield* runAction(action))
        assert.deepStrictEqual(yield* eventsOf(id), after)
      }),
    ),
  )
})

describe('an expiry that fails every time', () => {
  // A task that waits at plan_approval whose expiry fails for good: the
  // walk after the expiry cannot read the definition of the project.
  const failedExpiry = (owner: Database['Service']) =>
    Effect.gen(function* () {
      const id = yield* waitingTask
      yield* TestClock.adjust('72 hours')
      yield* owner.query('revoke select on definitions from nigel_app')
      for (let attempt = 1; attempt <= 8; attempt++) {
        assert.isTrue(yield* workStep)
        yield* TestClock.adjust('10 minutes')
      }
      yield* owner.query('grant select on definitions to nigel_app')
      return id
    })

  it.effect(
    'appends background.failed and leaves the task waiting and the gate open, and a decision is still taken',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const id = yield* failedExpiry(owner)
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-1), [
            {
              type: 'background.failed',
              payload: { kind: 'expire', attempts: 8, fault: 'DatabaseError' },
            },
          ])
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'waiting',
            reason: null,
            stage: 'plan_approval',
          })
          assert.deepStrictEqual(yield* gatesOf(id), [
            { gate: 'plan_approval', entry: 1, state: 'open' },
          ])
          assert.deepStrictEqual(yield* timersOf(id), [
            { key: 'plan_approval:1', attempts: 8, failed: true },
          ])
          assert.isFalse(yield* workStep)
          const reply = yield* approve(id, 'plan_approval')
          assert.isTrue('head' in reply)
          assert.deepStrictEqual(yield* timersOf(id), [])
          assert.deepStrictEqual(yield* gatesOf(id), [
            { gate: 'plan_approval', entry: 1, state: 'approved' },
          ])
        }),
      ),
  )

  it.effect('runs again once an owner arms it', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const id = yield* failedExpiry(owner)
        yield* armActions({ task: id, writer: 'person', actor: alice })
        assert.deepStrictEqual(yield* stateOf(id), {
          state: 'waiting',
          reason: null,
          stage: 'plan_approval',
        })
        assert.isTrue(yield* workStep)
        assert.deepStrictEqual((yield* typesOf(id)).slice(-3), [
          'background.armed',
          'gate.expired',
          'task.needs_decision',
        ])
        assert.deepStrictEqual(yield* stateOf(id), {
          state: 'needs_decision',
          reason: 'gate_expired',
          stage: 'plan_approval',
        })
      }),
    ),
  )
})
