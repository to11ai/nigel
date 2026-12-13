import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { newId } from '../../src/store/ids.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { loadDefinition } from '../../src/store/snapshots.ts'
import { withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { testDatabaseUpTo } from '../helpers/database.ts'
import {
  applyProcess,
  chain,
  claimOf,
  eventsOf,
  newTask,
  queuedRun,
  readOpenGate,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { report } from '../helpers/runner.ts'
import { alice, testPeople, withStore } from '../helpers/store.ts'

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

describe('an upgrade', () => {
  it.effect('takes on a task that was created before its course was kept', () =>
    Effect.gen(function* () {
      const database = yield* testDatabaseUpTo('0008_tasks.sql')
      const test = Effect.gen(function* () {
        const { project, version } = yield* applyProcess(chain)
        const snapshot = yield* loadDefinition(database.app, project, version)
        // What creating a task wrote before 0009_walk.sql.
        const task = yield* newId('tsk', DateTime.makeUnsafe(0))
        const run = yield* newId('run', DateTime.makeUnsafe(0))
        const key = 'a'.repeat(64)
        yield* database.owner.query(
          `insert into tasks
               (id, project, number, definition_version, title, inputs, labels,
                state, stage, visits, created_at, updated_at)
             values ($1, $2, 1, $3, 'Add a health check',
                     '{"body":"","trust":"person"}', '[]', 'open', 'plan',
                     '{"plan":1}', $4, $4)`,
          [task, project, version, new Date(0)],
        )
        yield* database.owner.query(
          `insert into entries (task, stage, number, key)
             values ($1, 'plan', 1, $2)`,
          [task, key],
        )
        yield* database.owner.query(
          `insert into runs (id, task, stage, entry, kind, key, state)
             values ($1, $2, 'plan', 1, 'agent', $3, 'queued')`,
          [run, task, key],
        )
        yield* withTask(task, ({ append }) =>
          Effect.gen(function* () {
            yield* append({
              type: 'task.created',
              payload: {
                title: 'Add a health check',
                body: '',
                labels: [],
                needs: [],
                number: 1,
                definition: { version, digest: snapshot.digest },
                start: 'plan',
              },
              actor: alice,
            })
            yield* append({
              type: 'stage.entered',
              payload: { stage: 'plan', entry: 1 },
              actor: alice,
            })
            yield* append({
              type: 'run.queued',
              payload: { stage: 'plan', entry: 1, kind: 'agent' },
              actor: alice,
              run,
            })
          }),
        )
        yield* migrate(yield* readMigrations).pipe(
          Effect.provideService(Database, database.owner),
        )
        // A run queued before 0014_runs.sql has no provider, and no claim
        // takes it. It gets the one that a queue writes now.
        yield* database.owner.query(
          `update runs set provider = 'docker' where id = $1`,
          [run],
        )
        yield* succeed(task, { plan: 'Add GET /health.' })
        const events = (yield* eventsOf(task)).filter(
          ({ type }) =>
            !['run.started', 'run.spec', 'result.submitted'].includes(type),
        )
        assert.deepStrictEqual(events.slice(4, 6), [
          { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
          {
            type: 'stage.entered',
            payload: { stage: 'implement', entry: 1 },
          },
        ])
      })
      yield* test.pipe(
        Effect.provideService(Database, database.app),
        Effect.provide([testTransactionClock, testPeople, Admission.layer]),
      )
    }),
  )
})

describe('an upgrade to the table of gates', () => {
  it.effect(
    'opens the gate at which the walk left a task before the table of gates',
    () =>
      Effect.gen(function* () {
        const database = yield* testDatabaseUpTo('0014_runs.sql')
        const test = Effect.gen(function* () {
          const { project } = yield* applyProcess(gated)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const plan = { plan: 'Add GET /health.' }
          // What the end of the run wrote before 0015_gates.sql: the walk
          // entered the gate and stopped there, and the task stayed open.
          yield* withTask(id, ({ tx, append, save }) =>
            Effect.gen(function* () {
              yield* tx.query(
                `update runs set state = 'succeeded', result = $2, over = true
                  where id = $1`,
                [run, JSON.stringify(plan)],
              )
              yield* tx.query(
                `insert into entries (task, stage, number, key)
                   values ($1, 'plan_approval', 1, $2)`,
                [id, 'b'.repeat(64)],
              )
              yield* append({
                type: 'run.ended',
                payload: { state: 'succeeded', active_ms: 0, result: plan },
                actor: alice,
                run,
              })
              yield* append({
                type: 'stage.passed',
                payload: { stage: 'plan', entry: 1 },
                actor: alice,
              })
              yield* append({
                type: 'stage.entered',
                payload: { stage: 'plan_approval', entry: 1 },
                actor: alice,
              })
              yield* save({
                stage: 'plan_approval',
                visits: { plan: 1, plan_approval: 1 },
                verdicts: { plan: 'passed' },
                results: { plan },
              })
            }),
          )
          yield* migrate(yield* readMigrations).pipe(
            Effect.provideService(Database, database.owner),
          )
          yield* walkTask(id)
          assert.deepInclude((yield* eventsOf(id)).at(-1), {
            type: 'gate.opened',
          })
          assert.deepInclude(yield* rowOf(id), { state: 'waiting' })
          assert.deepInclude(yield* readOpenGate(id, 'plan_approval'), {
            entry: 1,
            subject: plan,
          })
          // The gate is open now, and the walk opens it no second time.
          const events = (yield* eventsOf(id)).length
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events)
        })
        yield* test.pipe(
          Effect.provideService(Database, database.app),
          Effect.provide([testTransactionClock, Admission.layer]),
        )
      }),
  )
})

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
            {
              type: 'run.started',
              payload: { runner: 'runner-1', recovery: { policy: 'verified' } },
            },
          ]
          // An agent hands in its result before the runner reports the end.
          const submitted = (stage: string, result: unknown) => ({
            type: 'result.submitted',
            payload: { stage, result },
          })
          const ended = (result: unknown) => ({
            type: 'run.ended',
            payload: {
              state: 'succeeded',
              result,
              active_ms: 1000,
              usage: { tokens: [] },
            },
          })
          const passed = (stage: string) => ({
            type: 'stage.passed',
            payload: { stage, entry: 1 },
          })
          // The spec of each run is the subject of the tests of the spec.
          const withoutSpecs = events.filter(({ type }) => type !== 'run.spec')
          assert.deepStrictEqual(withoutSpecs.slice(1), [
            ...steps('plan'),
            submitted('plan', { plan: 'Add GET /health.' }),
            ended({ plan: 'Add GET /health.' }),
            passed('plan'),
            ...steps('implement'),
            submitted('implement', {
              pr_url: 'https://example.com/acme/api/pull/7',
            }),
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
                usage: { tokens: [] },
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
          // The agent kept no result, so the run fails with no_result.
          const attempt = yield* claimOf(id)
          yield* report(attempt, { state: 'succeeded' }, 250)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(5), [
            {
              type: 'run.ended',
              payload: {
                state: 'failed',
                reason: 'no_result',
                active_ms: 250,
                usage: { tokens: [] },
              },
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
          // A second end of the attempt is refused and changes nothing.
          assert.deepInclude(
            yield* Effect.flip(report(attempt, { state: 'succeeded' }, 250)),
            { _tag: 'AttemptRefusedError', why: 'ended' },
          )
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect(
    'stops at a gate: the task enters it, the gate opens, the task waits, and nothing follows',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(gated)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* walkTask(id)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(
            events.slice(-3).map(({ type }) => type),
            ['stage.passed', 'stage.entered', 'gate.opened'],
          )
          assert.deepInclude(events.at(-2), {
            payload: { stage: 'plan_approval', entry: 1 },
          })
          assert.deepInclude(yield* rowOf(id), {
            state: 'waiting',
            stage: 'plan_approval',
          })
        }),
      ),
  )
})
