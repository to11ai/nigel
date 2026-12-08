import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { endRun } from '../../src/engine/end-run.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Database } from '../../src/store/database.ts'
import {
  applyProcess,
  chain,
  eventsOf,
  newTask,
  queuedRun,
  typesOf,
} from '../helpers/engine.ts'
import { withStore } from '../helpers/store.ts'

// A plan that a person approves before it is built.
const gated = `process:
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
    plan_approval:
      needs: plan
      approval: { who: approver, timeout: 72h }
    implement:
      needs: plan_approval
      agent: builder
      prompt: Implement the plan.
`

const created = ['task.created', 'stage.entered', 'run.queued']

// The row of a task as the walk leaves it.
const rowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, results, active_ms from tasks where id = $1',
      [task],
    )
    return row
  })

// Ends the newest queued run of the task with a result.
const succeed = (task: string, result: unknown, activeMs = 1000) =>
  Effect.flatMap(queuedRun(task), (run) =>
    endRun({ run, outcome: { state: 'succeeded', result }, activeMs }),
  )

describe('the end of a run', () => {
  it.effect(
    'takes the task along a chain to its end, and never enters a stage of another start',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* succeed(id, { pr_url: 'https://example.com/acme/api/pull/7' })
          yield* succeed(id, { ok: true, exit_code: 0 })
          const events = yield* eventsOf(id)
          const steps = (stage: string, entry = 1) => [
            { type: 'stage.entered', payload: { stage, entry } },
            {
              type: 'run.queued',
              payload: {
                stage,
                entry,
                kind: stage === 'check' ? 'action' : 'agent',
              },
            },
          ]
          const ended = (result: unknown) => ({
            type: 'run.ended',
            payload: { state: 'succeeded', result, active_ms: 1000 },
          })
          const passed = (stage: string) => ({
            type: 'stage.passed',
            payload: { stage, entry: 1 },
          })
          assert.deepStrictEqual(events.slice(1), [
            ...steps('plan'),
            ended({ plan: 'Add GET /health.' }),
            passed('plan'),
            ...steps('implement'),
            ended({ pr_url: 'https://example.com/acme/api/pull/7' }),
            passed('implement'),
            ...steps('check'),
            ended({ ok: true, exit_code: 0 }),
            passed('check'),
            { type: 'task.finished', payload: {} },
          ])
          assert.deepStrictEqual(yield* rowOf(id), {
            state: 'finished',
            reason: null,
            stage: 'check',
            results: {
              plan: { plan: 'Add GET /health.' },
              implement: { pr_url: 'https://example.com/acme/api/pull/7' },
              check: { ok: true, exit_code: 0 },
            },
            active_ms: '3000',
          })
          // A finished task is left alone.
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect('appends nothing when the walk is called again', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        // A queued run stops the walk.
        yield* walkTask(id)
        yield* walkTask(id)
        assert.deepStrictEqual(yield* typesOf(id), created)
        // The result of a run is taken once.
        yield* succeed(id, { plan: 'Add GET /health.' })
        const after = yield* typesOf(id)
        yield* walkTask(id)
        yield* walkTask(id)
        assert.deepStrictEqual(yield* typesOf(id), after)
      }),
    ),
  )

  it.effect(
    'makes the task need a decision when a command ends with 1, which is a stage that did not pass',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* succeed(id, { pr_url: 'https://example.com/acme/api/pull/7' })
          yield* succeed(id, { ok: false, exit_code: 1 })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-3), [
            {
              type: 'run.ended',
              payload: {
                state: 'succeeded',
                result: { ok: false, exit_code: 1 },
                active_ms: 1000,
              },
            },
            {
              type: 'stage.not_passed',
              payload: { stage: 'check', entry: 1 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'not_passed', stage: 'check' },
            },
          ])
          const row = yield* rowOf(id)
          assert.strictEqual(row?.state, 'needs_decision')
          assert.strictEqual(row?.reason, 'not_passed')
          // The result of the command is kept, also when it did not pass.
          assert.deepStrictEqual((row?.results as object | undefined) ?? {}, {
            plan: { plan: 'Add GET /health.' },
            implement: { pr_url: 'https://example.com/acme/api/pull/7' },
            check: { ok: false, exit_code: 1 },
          })
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect(
    'makes the task need a decision when a run failed, and gives its stage no verdict',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          yield* endRun({
            run,
            outcome: { state: 'failed', reason: 'no_result' },
            activeMs: 250,
          })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(3), [
            {
              type: 'run.ended',
              payload: { state: 'failed', reason: 'no_result', active_ms: 250 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'run_failed:no_result', stage: 'plan' },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            state: 'needs_decision',
            reason: 'run_failed:no_result',
            results: {},
            active_ms: '250',
          })
          // The end of a run that has ended changes nothing.
          yield* endRun({
            run,
            outcome: { state: 'failed', reason: 'no_result' },
            activeMs: 250,
          })
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect(
    'stops at a gate: the task enters it, stays open, and nothing follows',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(gated)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* walkTask(id)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-2), [
            { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
            {
              type: 'stage.entered',
              payload: { stage: 'plan_approval', entry: 1 },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            state: 'open',
            stage: 'plan_approval',
          })
        }),
      ),
  )
})
