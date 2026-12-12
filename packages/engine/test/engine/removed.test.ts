import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { isObject } from '../../src/store/structure.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  claimOf,
  eventsOf,
  newTask,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// A plan, then a change, then a check. Each test gives the change and the
// check the keys that it needs.
const process = (implement: string, check = '') => `process:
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
    implement:
      needs: plan
      agent: builder
      prompt: Implement the plan.
      result:
        type: object
        required: [pr_url]
        properties:
          pr_url: { type: string }
${implement}
    check:
      needs: implement
      run: npm test
      environment: docker-node
${check}
`

// Removes the result of the first run of the task that ended: the plan.
const removePlan = (task: string) =>
  Effect.gen(function* () {
    const thread = yield* readThread(yield* Database, task)
    const ended = thread.find(({ type }) => type === 'run.ended')
    return yield* removePayload(task, ended?.cursor ?? '', 'A secret.', alice)
  })

// Claims the change, removes the plan, and ends the change with its result.
// Why claimed first: a prompt that would hold the removed plan starts no run
// until a move decides, and a run that was claimed before the removal goes
// on.
const implementWithoutPlan = (task: string, pr_url: string) =>
  Effect.gen(function* () {
    const implement = yield* claimOf(task)
    yield* removePlan(task)
    yield* submit(implement, { pr_url })
    yield* report(implement, { state: 'succeeded' })
  })

// The row of the task, as far as these tests read it.
const rowOf = (on: Statements, task: string) =>
  Effect.map(
    on.query(
      'select state, reason, stage, results, emptied from tasks where id = $1',
      [task],
    ),
    ([row]) => row,
  )

// The entries of removed results in the list of emptied copies of a task.
const resultsOf = (emptied: unknown) =>
  Array.isArray(emptied)
    ? emptied.filter((copy) => isObject(copy) && copy.what === 'result')
    : emptied

const faults = (task: string) =>
  Effect.map(eventsOf(task), (events) =>
    events.flatMap(({ type, payload }) =>
      type === 'condition.evaluated' &&
      isObject(payload) &&
      typeof payload.fault === 'string'
        ? [payload.fault]
        : [],
    ),
  )

describe('a removed result', () => {
  it.effect(
    'an optional read cannot replace a removed result with a fallback',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(
              '',
              '      when: task.results.?plan.plan.orValue("") != ""',
            ),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* implementWithoutPlan(id, 'https://example.com/acme/api/1')
          assert.deepStrictEqual(yield* faults(id), [
            'the result of the stage "plan" was removed; a move of the task decides how it goes on',
          ])
        }),
      ),
  )

  it.effect(
    'stops nothing by itself, and stops the step whose `has()` reads it',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process('', '      when: has(task.results.plan)'),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          const implement = yield* claimOf(id)
          yield* removePlan(id)
          const removed = yield* rowOf(database.app, id)
          assert.strictEqual(removed?.state, 'open')
          assert.strictEqual(removed?.stage, 'implement')
          assert.deepStrictEqual(removed?.results, {})
          yield* submit(implement, { pr_url: 'https://example.com/acme/api/1' })
          yield* report(implement, { state: 'succeeded' })
          const stopped = yield* rowOf(database.app, id)
          assert.strictEqual(stopped?.state, 'needs_decision')
          assert.strictEqual(stopped?.reason, 'expression_error')
          assert.deepStrictEqual(yield* faults(id), [
            'the result of the stage "plan" was removed; a move of the task decides how it goes on',
          ])
        }),
      ),
  )

  it.effect('is read as missing once a move decided', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process('', '      when: has(task.results.plan)'),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Add GET /health.' })
        yield* implementWithoutPlan(id, 'https://example.com/acme/api/1')
        // The owner decides: the change is made again without the plan.
        yield* moveTask({
          task: id,
          stage: 'implement',
          writer: 'person',
          actor: alice,
        })
        const decided = yield* rowOf(database.app, id)
        assert.deepStrictEqual(resultsOf(decided?.emptied), [
          { what: 'result', stage: 'plan', decided: true },
        ])
        yield* succeed(id, { pr_url: 'https://example.com/acme/api/2' })
        const skipped = yield* rowOf(database.app, id)
        assert.strictEqual(skipped?.state, 'finished')
        const skips = (yield* eventsOf(id)).filter(
          ({ type }) => type === 'stage.skipped',
        )
        assert.deepStrictEqual(
          skips.map(({ payload }) => payload),
          [{ stage: 'check' }],
        )
      }),
    ),
  )

  it.effect('is read again from a new result of its stage', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process('', '      when: has(task.results.plan)'),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Add GET /health.' })
        yield* removePlan(id)
        yield* moveTask({
          task: id,
          stage: 'plan',
          writer: 'person',
          actor: alice,
        })
        yield* succeed(id, { plan: 'Add GET /ready.' })
        const planned = yield* rowOf(database.app, id)
        assert.deepStrictEqual(resultsOf(planned?.emptied), [])
        assert.deepStrictEqual(planned?.results, {
          plan: { plan: 'Add GET /ready.' },
        })
        yield* succeed(id, { pr_url: 'https://example.com/acme/api/1' })
        const checked = yield* rowOf(database.app, id)
        assert.strictEqual(checked?.stage, 'check')
        assert.strictEqual(checked?.state, 'open')
      }),
    ),
  )

  // Each step that evaluates an expression after the change: the key and
  // what the change or the check declares. Each would give a value without
  // the removal.
  const steps: ReadonlyArray<[string, string, string]> = [
    ['`stops`', '      stops: has(task.results.plan)', ''],
    ['`passes`', '      passes: has(task.results.plan) || true', ''],
    ['`when`', '', '      when: has(task.results.plan) || true'],
    [
      'the `url` of an artifact',
      `      artifacts:
        - url: 'has(task.results.plan) ? result.pr_url : "https://example.com"'`,
      '',
    ],
    [
      'the `document` of an artifact',
      `      artifacts:
        - title: Plan
          document: 'has(task.results.plan) ? "a plan" : "no plan"'`,
      '',
    ],
    [
      '`task.results[name]`, which reads every removed result',
      '      passes: task.results.exists(k, k == "x" && task.results[k] == null) || true',
      '',
    ],
    [
      '`task.results` as a whole, which reads every removed result',
      '      passes: result.pr_url in task.results || true',
      '',
    ],
  ]
  for (const [name, implement, check] of steps) {
    it.effect(`makes the task need a decision at ${name}`, () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process(implement, check))
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* implementWithoutPlan(id, 'https://example.com/acme/api/1')
          const stopped = yield* rowOf(database.app, id)
          assert.strictEqual(stopped?.state, 'needs_decision')
          assert.strictEqual(stopped?.reason, 'expression_error')
          assert.strictEqual(
            (yield* typesOf(id)).includes('artifact.added'),
            false,
          )
        }),
      ),
    )
  }

  it.effect('stops no step that reads another result', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process('      passes: has(task.results.implement)'),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Add GET /health.' })
        yield* implementWithoutPlan(id, 'https://example.com/acme/api/1')
        const checked = yield* rowOf(database.app, id)
        assert.strictEqual(checked?.state, 'open')
        assert.strictEqual(checked?.stage, 'check')
      }),
    ),
  )
})
