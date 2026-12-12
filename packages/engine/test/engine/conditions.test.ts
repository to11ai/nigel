import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldEvents } from '../../src/engine/fold.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { alice, withStore } from '../helpers/store.ts'

// A plan, then a change, then a check. Each test gives the plan stage the
// keys that it needs.
const process = (plan: string, implement = '') => `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan, kind, priority, score, stuck, steps, details]
        properties:
          plan: { type: string }
          kind: { type: string, enum: [bug, docs] }
          priority: { type: integer, enum: [1, 2, 3] }
          score: { type: integer }
          stuck: { type: boolean }
          steps: { type: array, items: { type: string, enum: [route, test] } }
          details:
            type: object
            required: [size]
            properties:
              size: { type: number }
${plan}
    implement:
      needs: plan
      agent: builder
      prompt: Implement the plan.
${implement}
    check:
      needs: implement
      run: npm test
      environment: docker-node
`

const plan = {
  plan: 'Add GET /health.',
  kind: 'bug',
  priority: 2,
  score: 90,
  stuck: false,
  steps: ['route', 'test'],
  details: { size: 2.5 },
}

const conditions = (task: string) =>
  Effect.map(eventsOf(task), (events) =>
    events.filter(({ type }) => type === 'condition.evaluated'),
  )

describe('a condition', () => {
  it.effect('records a skipped stage as missing at the optional step', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process(
            `      when: 'false'`,
            `      when: 'task.results[?"plan"].?plan.orValue("") == ""'`,
          ),
        )
        const { id } = yield* createTask(newTask(project))
        const [, condition] = yield* conditions(id)
        assert.deepStrictEqual(
          (condition?.payload as { reads: unknown } | undefined)?.reads,
          [{ read: 'task.results.plan', kind: 'missing' }],
        )
        assert.deepInclude(condition?.payload as object, { value: true })
      }),
    ),
  )

  it.effect(
    'skips a stage whose when is false, without a run, and the stage after it starts',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process('', `      when: "'docs' in task.labels"`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(8), [
            {
              type: 'condition.evaluated',
              payload: {
                stage: 'implement',
                key: 'when',
                expression: "'docs' in task.labels",
                value: false,
                reads: [{ read: 'task.labels', kind: 'list', size: 1 }],
              },
            },
            { type: 'stage.skipped', payload: { stage: 'implement' } },
            { type: 'stage.entered', payload: { stage: 'check', entry: 1 } },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 1, kind: 'action' },
            },
          ])
          // A second walk evaluates nothing again.
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect(
    'reads stops before passes: a true stops needs a decision, and passes is not read',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`      stops: result.stuck
      passes: result.score > 80`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { ...plan, stuck: true })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(7), [
            {
              type: 'condition.evaluated',
              payload: {
                stage: 'plan',
                key: 'stops',
                expression: 'result.stuck',
                value: true,
                reads: [{ read: 'result.stuck', value: true }],
              },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'stopped', stage: 'plan' },
            },
          ])
        }),
      ),
  )

  it.effect(
    'makes a stage that passed by its kind not pass when passes is false',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`      passes: result.score > 95`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          assert.deepStrictEqual((yield* eventsOf(id)).slice(7), [
            {
              type: 'condition.evaluated',
              payload: {
                stage: 'plan',
                key: 'passes',
                expression: 'result.score > 95',
                value: false,
                // A number of a result is recorded by its kind alone.
                reads: [{ read: 'result.score', kind: 'integer' }],
              },
            },
            {
              type: 'stage.not_passed',
              payload: { stage: 'plan', entry: 1 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'not_passed', stage: 'plan' },
            },
          ])
        }),
      ),
  )

  it.effect(
    'records a text and a number of an enum and a count of task.visits as they are, and every other value by its kind',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`      passes: >-
        result.kind != "docs" && task.visits.plan >= 1
        && size(result.plan) > 0 && size(result.steps) > 0
        && size(result.details) > 0 && result.details.size > 1.0
        && size(task.results) >= 0 && result.steps[0] == "route"
        && result.priority == 2`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const [condition] = yield* conditions(id)
          assert.deepStrictEqual(
            (condition?.payload as { reads: unknown } | undefined)?.reads,
            [
              { read: 'result.kind', value: 'bug' },
              { read: 'task.visits.plan', value: 1 },
              { read: 'result.plan', kind: 'text', size: 16 },
              { read: 'result.steps', kind: 'list', size: 2 },
              { read: 'result.details', kind: 'map', size: 1 },
              { read: 'result.details.size', kind: 'number' },
              { read: 'task.results', kind: 'map', size: 1 },
              // An item of a list is recorded by its kind, also where its
              // schema declares an enum: `prefixItems` can give the same
              // place another schema.
              { read: 'result.steps[0]', kind: 'text', size: 5 },
              { read: 'result.priority', value: 2 },
            ],
          )
          assert.deepInclude(condition?.payload as object, { value: true })
          assert.include(yield* typesOf(id), 'stage.passed')
        }),
      ),
  )

  it.effect(
    'records a read below a join of a value that cel.bind holds and the same value read plainly',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(
              `      passes: 'cel.bind(x, result.details, (true ? x : result.details).size > 1.0)'`,
            ),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const [condition] = yield* conditions(id)
          assert.deepStrictEqual(
            (condition?.payload as { reads: unknown } | undefined)?.reads,
            [
              { read: 'result.details', kind: 'map', size: 1 },
              { read: 'result.details.size', kind: 'number' },
            ],
          )
        }),
      ),
  )

  it.effect(
    'records a value at an enum by its kind when it is none of its values',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
      result:
        type: object
        required: [kind]
        properties:
          kind: { type: string, enum: [bug, docs] }
      stops: result.kind == "docs"
`)
          const { id } = yield* createTask(newTask(project))
          // The file of a failed command, which no check holds to its
          // schema.
          yield* succeed(id, { ok: false, exit_code: 1, kind: 'private' })
          const [condition] = yield* conditions(id)
          assert.deepStrictEqual(
            (condition?.payload as { reads: unknown } | undefined)?.reads,
            [{ read: 'result.kind', kind: 'text', size: 7 }],
          )
        }),
      ),
  )

  it.effect(
    'needs a decision for a condition that cannot be evaluated, which is never false',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`      passes: int(result.plan) > 0`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const events = yield* eventsOf(id)
          const [condition] = yield* conditions(id)
          const payload = condition?.payload as Record<string, unknown>
          assert.isFalse(Object.hasOwn(payload, 'value'))
          assert.isString(payload.fault)
          assert.deepStrictEqual(events.at(-1), {
            type: 'task.needs_decision',
            payload: { reason: 'expression_error', stage: 'plan' },
          })
          assert.notInclude(
            events.map(({ type }) => type),
            'stage.not_passed',
          )
        }),
      ),
  )

  it.effect(
    'can be read again from the thread while its result is there, and not after a removal',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`      passes: result.score > 80`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const database = yield* Database
          const upTo = Effect.gen(function* () {
            const thread = yield* readThread(database, id)
            const at = thread.findIndex(
              ({ type }) => type === 'condition.evaluated',
            )
            return foldEvents(thread.slice(0, at + 1)).results.plan
          })
          assert.deepStrictEqual(yield* upTo, plan)
          const thread = yield* readThread(database, id)
          const ended = thread.find(({ type }) => type === 'run.ended')
          const condition = thread.find(
            ({ type }) => type === 'condition.evaluated',
          )
          yield* removePayload(id, ended?.cursor ?? '', 'A secret.', alice)
          assert.isUndefined(yield* upTo)
          // The condition read a truth value of the result: its owner takes
          // that out as well, and the fold still gives the rows.
          yield* removePayload(id, condition?.cursor ?? '', 'A secret.', alice)
        }),
      ),
  )
})
