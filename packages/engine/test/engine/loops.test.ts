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
  claimOf,
  eventsOf,
  newTask,
  succeed,
} from '../helpers/engine.ts'
import { driftOf } from '../helpers/fold.ts'
import { report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, testPeople, withStore } from '../helpers/store.ts'

// The loop `build` of the fixture with another `max`, and a stage after it.
// `when` and `stops` of `check` come from each test.
const build = (max: number, check = '') => `process:
  start: build
  stages:
    build:
      loop:
        max: ${max}
        stages:
          implement:
            agent: builder
            prompt: Implement the approved plan.
            result:
              type: object
              required: [pr_url]
              properties:
                pr_url: { type: string }
          check:
            needs: implement
            run: npm test
            environment: docker-node
${check}
    deploy:
      needs: build
      run: npm run deploy
      environment: docker-node
`

const passed = { ok: true, exit_code: 0 }
const failed = { ok: false, exit_code: 1 }

// The row of a task as the walk leaves it.
const rowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, visits, verdicts, results, rounds from tasks where id = $1',
      [task],
    )
    return row
  })

// The events of a thread from the one at `from` on.
const eventsFrom = (task: string, from: number) =>
  Effect.map(eventsOf(task), (events) => events.slice(from))

describe('a loop', () => {
  it.effect(
    'is entered with its first round, and the task stands at the stage inside it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          assert.deepStrictEqual(yield* eventsFrom(id, 1), [
            { type: 'stage.entered', payload: { stage: 'planning', entry: 1 } },
            {
              type: 'loop.round_started',
              payload: { loop: 'planning', entry: 1, round: 1 },
            },
            { type: 'stage.entered', payload: { stage: 'plan', entry: 1 } },
            {
              type: 'run.queued',
              payload: { stage: 'plan', entry: 1, kind: 'agent' },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            stage: 'plan',
            rounds: { planning: 1 },
          })
          yield* succeed(id, { plan: 'Add GET /health.' })
          const events = yield* eventsOf(id)
          // The claim and the result add run.started, run.spec and
          // result.submitted before run.ended.
          assert.deepStrictEqual(events.slice(9, 11), [
            { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
            {
              type: 'stage.entered',
              payload: { stage: 'plan_approval', entry: 1 },
            },
          ])
          assert.deepStrictEqual(
            events.slice(11).map(({ type }) => type),
            ['gate.opened'],
          )
          assert.deepInclude(yield* rowOf(id), { stage: 'plan_approval' })
          // The gate waits, and nothing more happens.
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
        }),
      ),
  )

  it.effect(
    'starts another round when a stage did not pass, reads when again, and passes with a round that passed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            build(3, '            when: task.visits.implement < 2'),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { pr_url: 'https://example.com/acme/api/1' })
          yield* succeed(id, failed)
          const round = (yield* eventsOf(id)).length
          yield* succeed(id, { pr_url: 'https://example.com/acme/api/2' })
          const types = (yield* eventsFrom(id, 0)).map(({ type }) => type)
          assert.deepStrictEqual(
            // Left out: the conditions, and what the attempt wrote before
            // its end.
            (yield* eventsFrom(id, round - 4)).filter(
              ({ type }) =>
                ![
                  'condition.evaluated',
                  'run.started',
                  'run.spec',
                  'result.submitted',
                ].includes(type),
            ),
            [
              {
                type: 'stage.not_passed',
                payload: { stage: 'check', entry: 1 },
              },
              {
                type: 'loop.round_started',
                payload: { loop: 'build', entry: 1, round: 2 },
              },
              {
                type: 'stage.entered',
                payload: { stage: 'implement', entry: 2 },
              },
              {
                type: 'run.queued',
                payload: { stage: 'implement', entry: 2, kind: 'agent' },
              },
              {
                type: 'run.ended',
                payload: {
                  state: 'succeeded',
                  result: { pr_url: 'https://example.com/acme/api/2' },
                  active_ms: 1000,
                  usage: { tokens: [] },
                },
              },
              {
                type: 'stage.passed',
                payload: { stage: 'implement', entry: 2 },
              },
              // In round 2 `when` of `check` is false.
              { type: 'stage.skipped', payload: { stage: 'check' } },
              { type: 'stage.passed', payload: { stage: 'build', entry: 1 } },
              { type: 'stage.entered', payload: { stage: 'deploy', entry: 1 } },
              {
                type: 'run.queued',
                payload: { stage: 'deploy', entry: 1, kind: 'action' },
              },
            ],
          )
          assert.strictEqual(
            types.filter((type) => type === 'condition.evaluated').length,
            2,
          )
          assert.deepInclude(yield* rowOf(id), {
            stage: 'deploy',
            // A loop counts its entries and not its rounds.
            visits: { build: 1, implement: 2, check: 1, deploy: 1 },
            verdicts: {
              build: 'passed',
              implement: 'passed',
              check: 'skipped',
            },
            rounds: { build: 2 },
          })
          // The latest result of a stage after two rounds.
          assert.deepInclude((yield* rowOf(id))?.results, {
            implement: { pr_url: 'https://example.com/acme/api/2' },
          })
        }),
      ),
  )

  it.effect(
    'needs a decision with the loop and its rounds after max rounds without a pass',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(build(2))
          const { id } = yield* createTask(newTask(project))
          for (const n of [1, 2]) {
            yield* succeed(id, { pr_url: `https://example.com/acme/api/${n}` })
            yield* succeed(id, failed)
          }
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-3), [
            { type: 'stage.not_passed', payload: { stage: 'check', entry: 2 } },
            {
              type: 'stage.not_passed',
              payload: { stage: 'build', entry: 1, rounds: 2 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'not_passed', stage: 'build', rounds: 2 },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            state: 'needs_decision',
            reason: 'not_passed',
          })
        }),
      ),
  )

  it.effect(
    'inside a loop that used up its rounds starts no new round of the loop around it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: outer
  stages:
    outer:
      loop:
        max: 3
        stages:
          inner:
            loop:
              max: 1
              stages:
                check:
                  run: npm test
                  environment: docker-node
`)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, failed)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-3), [
            { type: 'stage.not_passed', payload: { stage: 'check', entry: 1 } },
            {
              type: 'stage.not_passed',
              payload: { stage: 'inner', entry: 1, rounds: 1 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'not_passed', stage: 'inner', rounds: 1 },
            },
          ])
          assert.notDeepInclude(events, {
            type: 'loop.round_started',
            payload: { loop: 'outer', entry: 1, round: 2 },
          })
        }),
      ),
  )

  it.effect(
    'opens every stage inside it for the next round, and a new entry of a loop starts at round 1',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: outer
  stages:
    outer:
      loop:
        stages:
          inner:
            loop:
              stages:
                check:
                  run: npm test
                  environment: docker-node
          review:
            needs: inner
            run: npm run review
            environment: docker-node
`)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, passed)
          const from = (yield* eventsOf(id)).length
          yield* succeed(id, failed)
          // After run.started and run.spec of the claim.
          assert.deepStrictEqual(yield* eventsFrom(id, from + 2), [
            {
              type: 'run.ended',
              payload: {
                state: 'succeeded',
                result: failed,
                active_ms: 1000,
                usage: { tokens: [] },
              },
            },
            {
              type: 'stage.not_passed',
              payload: { stage: 'review', entry: 1 },
            },
            {
              type: 'loop.round_started',
              payload: { loop: 'outer', entry: 1, round: 2 },
            },
            { type: 'stage.entered', payload: { stage: 'inner', entry: 2 } },
            {
              type: 'loop.round_started',
              payload: { loop: 'inner', entry: 2, round: 1 },
            },
            { type: 'stage.entered', payload: { stage: 'check', entry: 2 } },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 2, kind: 'action' },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            stage: 'check',
            verdicts: {},
            rounds: { outer: 2, inner: 1 },
          })
        }),
      ),
  )

  it.effect(
    'needs a decision when stops is true or a run failed inside it, and uses up no round',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            build(3, '            stops: "!result.ok"'),
          )
          const stopped = yield* createTask(newTask(project))
          yield* succeed(stopped.id, {
            pr_url: 'https://example.com/acme/api/1',
          })
          yield* succeed(stopped.id, failed)
          const lost = yield* createTask(newTask(project))
          // Its agent kept no result.
          yield* report(yield* claimOf(lost.id), { state: 'succeeded' }, 10)
          for (const [task, reason] of [
            [stopped.id, 'stopped'],
            [lost.id, 'run_failed:no_result'],
          ] as const) {
            const events = yield* eventsOf(task)
            assert.deepInclude(yield* rowOf(task), {
              state: 'needs_decision',
              reason,
              rounds: { build: 1 },
            })
            assert.notInclude(
              events.map(({ type }) => type),
              'stage.not_passed',
            )
          }
        }),
      ),
  )

  it.effect(
    'does not make the sixth entry of a stage: the task needs a decision',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(build(10))
          const { id } = yield* createTask(newTask(project))
          for (const n of [1, 2, 3, 4, 5]) {
            yield* succeed(id, { pr_url: `https://example.com/acme/api/${n}` })
            yield* succeed(id, failed)
          }
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-2), [
            {
              type: 'loop.round_started',
              payload: { loop: 'build', entry: 1, round: 6 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'max_visits', stage: 'implement' },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            state: 'needs_decision',
            reason: 'max_visits',
            visits: { build: 1, implement: 5, check: 5 },
          })
        }),
      ),
  )
})

describe('an upgrade', () => {
  it.effect(
    'starts round 1 of a loop that a task entered before its rounds were kept',
    () =>
      Effect.gen(function* () {
        const database = yield* testDatabaseUpTo('0009_walk.sql')
        const test = Effect.gen(function* () {
          const { project, version } = yield* applyProcess(build(3))
          const snapshot = yield* loadDefinition(database.app, project, version)
          // What the walk wrote before 0010_loops.sql: it entered the loop
          // and stood still at it.
          const task = yield* newId('tsk', DateTime.makeUnsafe(0))
          yield* database.owner.query(
            `insert into tasks
                 (id, project, number, definition_version, title, inputs,
                  labels, state, stage, course, visits, created_at, updated_at)
               values ($1, $2, 1, $3, 'Add a health check',
                       '{"body":"","trust":"person"}', '[]', 'open', 'build',
                       'build', '{"build":1}', $4, $4)`,
            [task, project, version, new Date(0)],
          )
          yield* database.owner.query(
            `insert into entries (task, stage, number, key)
               values ($1, 'build', 1, $2)`,
            [task, 'a'.repeat(64)],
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
                  start: 'build',
                },
                actor: alice,
              })
              yield* append({
                type: 'stage.entered',
                payload: { stage: 'build', entry: 1 },
                actor: alice,
              })
            }),
          )
          yield* migrate(yield* readMigrations).pipe(
            Effect.provideService(Database, database.owner),
          )
          yield* walkTask(task)
          assert.deepStrictEqual(yield* eventsFrom(task, 2), [
            {
              type: 'loop.round_started',
              payload: { loop: 'build', entry: 1, round: 1 },
            },
            {
              type: 'stage.entered',
              payload: { stage: 'implement', entry: 1 },
            },
            {
              type: 'run.queued',
              payload: { stage: 'implement', entry: 1, kind: 'agent' },
            },
          ])
          // A stage of the loop passes and one does not: the next round
          // opens both, in the row and in the fold.
          yield* succeed(task, { pr_url: 'https://example.com/acme/api/1' })
          yield* succeed(task, failed)
          assert.deepInclude(yield* rowOf(task), {
            verdicts: {},
            rounds: { build: 2 },
          })
          assert.deepStrictEqual(yield* driftOf(database.owner), [])
        })
        yield* test.pipe(
          Effect.provideService(Database, database.app),
          Effect.provide([testTransactionClock, testPeople, Admission.layer]),
        )
      }),
  )
})
