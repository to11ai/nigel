import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask, inspectUsage } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { endAttempt } from '../../src/runs/end.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { checkLeases, runnerGone } from '../../src/runs/leases.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { applyRetention } from '../../src/store/retention.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const engine = { kind: 'engine', id: 'engine' } as const
const runner = { kind: 'runner', id: 'runner-1' } as const

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, holder, over, active_ms from runs where id = $1',
      [run],
    )
    return row
  })

const activeOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select active_ms from tasks where id = $1',
      [task],
    )
    return Number(row?.active_ms)
  })

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.slice(from).map(({ type, payload, actor, run, attempt }) => ({
      type,
      payload,
      actor,
      run,
      attempt,
    }))
  })

// Why a query: a read of a thread gives one page.
const countOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select count(*)::int as events from events where task = $1',
      [task],
    )
    return Number(row?.events)
  })

// A task at its agent stage `plan`, whose run a runner claimed and reported
// 3 s of active time for.
const claimedPlan = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  const attempt = yield* claimed
  yield* heartbeat({
    attempts: [{ run: attempt.run, attempt: attempt.attempt, activeMs: 3000 }],
  })
  assert.strictEqual(attempt.task, id)
  return attempt
})

const move = (task: string) =>
  moveTask({ task, stage: 'plan', writer: 'person', actor: alice })

const confirm = (
  of: { readonly run: string; readonly attempt: number },
  activeMs = 5000,
) => confirmOver({ run: of.run, attempt: of.attempt, activeMs })

describe('execution across a lost connection', () => {
  it.effect.each(['completion', 'cancellation', 'loss'] as const)(
    'reconstructs the attempt on both sides of the commit of %s',
    (transition) =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const cancelled = transition === 'cancellation'
          if (!cancelled) yield* submit(plan, { plan: 'kept' })
          const change = Effect.gen(function* () {
            if (cancelled) {
              yield* cancelTask({
                task: plan.task,
                writer: 'person',
                actor: alice,
              })
            } else if (transition === 'loss') {
              yield* runnerGone('runner-1')
            } else {
              yield* endAttempt({
                ...plan,
                activeMs: 5000,
                pending: 'cleanup',
                outcome: { state: 'succeeded' },
              })
            }
          })
          const claim = {
            task: plan.task,
            run: plan.run,
            attempt: 1,
            provider: 'docker',
            held: true,
            terminationPending: true,
            cleanupPending: true,
          }
          const lost = Effect.fail(
            new NoAnswerError({ message: 'connection lost', cause: undefined }),
          )
          for (const committed of [false, true]) {
            const crash = Database.of({
              query: app.query,
              transaction: (body) =>
                committed
                  ? Effect.andThen(app.transaction(body), lost)
                  : app.transaction((tx) => Effect.andThen(body(tx), lost)),
            })
            const error = yield* Effect.flip(
              Effect.provideService(change, Database, crash),
            )
            assert.instanceOf(error, NoAnswerError)
            if (!committed) {
              assert.deepInclude(yield* rowOf(plan.run), { state: 'running' })
              assert.deepStrictEqual(yield* outstandingExecutions, [claim])
            }
          }
          assert.deepInclude(
            yield* Effect.flip(report(plan, { state: 'succeeded' })),
            { _tag: 'AttemptRefusedError' },
          )
          if (cancelled) {
            assert.deepStrictEqual(yield* outstandingExecutions, [claim])
            yield* confirmOver({
              ...plan,
              activeMs: 5000,
              pending: 'termination',
            })
          } else {
            const events = yield* writtenFrom(plan.task, 0)
            assert.deepInclude(
              events.find((e) => e.type === 'run.ended')?.payload,
              {
                state: 'succeeded',
                result: { plan: 'kept' },
              },
            )
          }
          yield* runnerGone('runner-1')
          yield* confirm(plan)
          assert.deepStrictEqual(yield* outstandingExecutions, [
            {
              ...claim,
              held: false,
              terminationPending: transition !== 'completion',
              cleanupPending: !cancelled,
            },
          ])
        }),
      ),
  )
})

describe('an attempt that a change ended', () => {
  it.effect(
    'counts the time of the last heartbeat at the change, and the rest at the confirmation, which queues the next run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const from = yield* countOf(plan.task)
          yield* move(plan.task)
          const ended = (yield* writtenFrom(plan.task, from)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            state: 'cancelled',
            reason: 'moved',
            active_ms: 3000,
            usage: { tokens: [] },
          })
          assert.strictEqual(yield* activeOf(plan.task), 3000)
          assert.deepInclude(yield* rowOf(plan.run), {
            holder: 'runner-1',
            over: false,
            active_ms: '3000',
          })
          const confirmedFrom = yield* countOf(plan.task)
          assert.deepStrictEqual(yield* confirm(plan), {
            held: true,
            keep: true,
          })
          const written = yield* writtenFrom(plan.task, confirmedFrom)
          assert.deepStrictEqual(
            written.map(({ type, payload, actor, run, attempt }) => ({
              type,
              payload,
              actor,
              run,
              attempt,
            })),
            [
              {
                type: 'run.over',
                payload: { way: 'confirmed', active_ms: 2000 },
                actor: runner,
                run: plan.run,
                attempt: 1,
              },
              {
                type: 'run.queued',
                payload: { stage: 'plan', entry: 2, kind: 'agent' },
                actor: engine,
                run: written[1]?.run,
                attempt: undefined,
              },
            ],
          )
          assert.strictEqual(yield* activeOf(plan.task), 5000)
          assert.deepStrictEqual(yield* inspectUsage({ task: plan.task }), {
            activeMs: 5000,
            attempts: [
              {
                outcome: 'cancelled',
                activeMs: 5000,
                coverage: 'unknown',
                source: null,
              },
            ],
            tokens: [],
            usd: null,
          })
          assert.deepInclude(yield* rowOf(plan.run), {
            holder: null,
            over: true,
            active_ms: '5000',
          })
          // A repeat finds the attempt over through its confirmation.
          const repeated = yield* countOf(plan.task)
          assert.deepStrictEqual(yield* confirm(plan, 9000), {
            held: true,
            keep: true,
          })
          assert.strictEqual(yield* countOf(plan.task), repeated)
          assert.strictEqual(yield* activeOf(plan.task), 5000)
        }),
      ),
  )

  it.effect(
    'adds no time at the confirmation when the runner reports less than the last heartbeat',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* cancelTask({ task: plan.task, writer: 'person', actor: alice })
          const from = yield* countOf(plan.task)
          assert.deepInclude(yield* confirm(plan, 1000), { held: true })
          const [over] = yield* writtenFrom(plan.task, from)
          assert.deepStrictEqual(over?.payload, {
            way: 'confirmed',
            active_ms: 0,
          })
          assert.strictEqual(yield* activeOf(plan.task), 3000)
        }),
      ),
  )

  it.effect(
    'is left to its runner until its deadline, also on a late check, and is then over without more time',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* move(plan.task)
          const from = yield* countOf(plan.task)
          // A late check gives no grace and ends nothing.
          yield* checkLeases({ started: true })
          assert.strictEqual(yield* countOf(plan.task), from)
          assert.deepInclude(yield* rowOf(plan.run), {
            holder: 'runner-1',
            over: false,
          })
          yield* passing('1 minute')
          const written = yield* writtenFrom(plan.task, from)
          assert.deepStrictEqual(
            written.map(({ type, payload, actor, attempt }) => ({
              type,
              payload,
              actor,
              attempt,
            })),
            [
              {
                type: 'run.over',
                payload: { way: 'deadline', active_ms: 0 },
                actor: engine,
                attempt: 1,
              },
              {
                type: 'run.queued',
                payload: { stage: 'plan', entry: 2, kind: 'agent' },
                actor: engine,
                attempt: undefined,
              },
            ],
          )
          assert.strictEqual(yield* activeOf(plan.task), 3000)
          assert.deepInclude(yield* rowOf(plan.run), {
            holder: null,
            over: true,
          })
          // The confirmation that comes after it holds nothing.
          const after = yield* countOf(plan.task)
          assert.deepStrictEqual(yield* confirm(plan), {
            held: false,
            keep: true,
          })
          assert.strictEqual(yield* countOf(plan.task), after)
        }),
      ),
  )

  it.effect('is over at once with runner_gone when its runner is gone', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* move(plan.task)
        const from = yield* countOf(plan.task)
        yield* runnerGone('runner-1')
        const written = yield* writtenFrom(plan.task, from)
        assert.deepStrictEqual(
          written.map(({ type, payload }) => ({ type, payload })),
          [
            {
              type: 'run.over',
              payload: { way: 'runner_gone', active_ms: 0 },
            },
            {
              type: 'run.queued',
              payload: { stage: 'plan', entry: 2, kind: 'agent' },
            },
          ],
        )
        assert.deepInclude(yield* confirm(plan), { held: false })
        const after = yield* countOf(plan.task)
        yield* runnerGone('runner-1')
        assert.strictEqual(yield* countOf(plan.task), after)
      }),
    ),
  )

  it.effect(
    'after the third refused result is over only through the confirmation, which counts the time',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* submit(plan, { plan: 1 })
          yield* submit(plan, { plan: 2 })
          const from = yield* countOf(plan.task)
          yield* submit(plan, { plan: 3 })
          const ended = (yield* writtenFrom(plan.task, from)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            state: 'failed',
            reason: 'result_invalid',
            active_ms: 3000,
          })
          assert.strictEqual(yield* activeOf(plan.task), 3000)
          yield* checkLeases({ started: true })
          assert.deepInclude(yield* rowOf(plan.run), { over: false })
          const before = yield* countOf(plan.task)
          assert.deepStrictEqual(yield* confirm(plan), {
            held: true,
            keep: true,
          })
          const written = yield* writtenFrom(plan.task, before)
          assert.deepStrictEqual(
            written.map(({ type, payload }) => ({ type, payload })),
            [
              {
                type: 'run.over',
                payload: { way: 'confirmed', active_ms: 2000 },
              },
            ],
          )
          assert.strictEqual(yield* activeOf(plan.task), 5000)
          assert.deepInclude(
            (yield* foldTask(yield* Database, plan.task)).runs[plan.run],
            { state: 'failed', holder: null, over: true, activeMs: 5000 },
          )
        }),
      ),
  )
})

describe('the confirmation', () => {
  it.effect(
    'holds nothing and changes nothing for a live attempt, an attempt that ended through its own report, and an older attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const before = yield* countOf(plan.task)
          assert.deepStrictEqual(yield* confirm(plan), {
            held: false,
            keep: true,
          })
          assert.strictEqual(yield* countOf(plan.task), before)
          assert.deepInclude(yield* rowOf(plan.run), {
            state: 'running',
            holder: 'runner-1',
          })
          // The lease runs out, and a second attempt holds the run.
          yield* passing('2 minutes')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          assert.deepStrictEqual(
            (yield* outstandingExecutions).map(({ attempt, held }) => [
              attempt,
              held,
            ]),
            [
              [1, false],
              [2, true],
            ],
          )
          const older = yield* countOf(plan.task)
          assert.deepInclude(yield* confirm(plan), { held: false })
          assert.strictEqual(yield* countOf(plan.task), older)
          yield* submit(second, { plan: 'kept' })
          yield* report(second, { state: 'succeeded' })
          assert.deepStrictEqual(
            (yield* outstandingExecutions).map((e) => e.attempt),
            [1],
          )
          const reported = yield* countOf(plan.task)
          assert.deepInclude(yield* confirm(second), { held: false })
          assert.strictEqual(yield* countOf(plan.task), reported)
        }),
      ),
  )

  it.effect(
    'answers yes for held on a repeat after a removal of the payload of run.over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* move(plan.task)
          assert.deepInclude(yield* confirm(plan), { held: true })
          const over = (yield* readThread(yield* Database, plan.task)).find(
            ({ type }) => type === 'run.over',
          )
          yield* removePayload(
            plan.task,
            over?.cursor ?? '',
            'Removed by hand.',
            alice,
          )
          const before = yield* countOf(plan.task)
          assert.deepInclude(yield* confirm(plan), { held: true })
          assert.strictEqual(yield* countOf(plan.task), before)
        }),
      ),
  )

  it.effect(
    'keeps no raw transcript of an attempt after a removal of what it wrote',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* appendEvents({
            run: plan.run,
            attempt: plan.attempt,
            key: 'k1',
            events: [{ type: 'agent.message', payload: { text: 'A secret.' } }],
          })
          yield* move(plan.task)
          const message = (yield* readThread(yield* Database, plan.task)).find(
            ({ type }) => type === 'agent.message',
          )
          yield* removePayload(
            plan.task,
            message?.cursor ?? '',
            'A secret.',
            alice,
          )
          assert.deepStrictEqual(yield* confirm(plan), {
            held: true,
            keep: false,
          })
          // A repeat answers the same.
          assert.deepStrictEqual(yield* confirm(plan), {
            held: true,
            keep: false,
          })
        }),
      ),
  )

  it.effect('keeps no raw transcript of an attempt after retention', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* cancelTask({ task: plan.task, writer: 'person', actor: alice })
        yield* TestClock.adjust('90 days')
        assert.strictEqual(yield* applyRetention(), 1)
        assert.deepStrictEqual(yield* confirm(plan), {
          held: true,
          keep: false,
        })
      }),
    ),
  )

  it.effect(
    'refuses an active time that is no whole number and an attempt that never started, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* move(plan.task)
          const before = yield* countOf(plan.task)
          assert.deepInclude(yield* Effect.flip(confirm(plan, -1)), {
            _tag: 'RunnerInputError',
            input: 'active_ms',
          })
          for (const attempt of [2, 0]) {
            assert.deepInclude(
              yield* Effect.flip(confirm({ run: plan.run, attempt })),
              { _tag: 'NotFoundError', what: 'attempt' },
            )
          }
          assert.strictEqual(yield* countOf(plan.task), before)
        }),
      ),
  )
})
