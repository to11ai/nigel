import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { endRun } from '../../src/engine/end-run.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Database } from '../../src/store/database.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  applyProcess,
  chain,
  eventsOf,
  newTask,
  queuedRun,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// A runner claims the run: its first attempt starts.
const claim = (task: string, run: string) =>
  withTask(task, ({ tx, append }) =>
    Effect.gen(function* () {
      yield* tx.query(`update runs set state = 'running' where id = $1`, [run])
      yield* append({
        type: 'run.started',
        payload: {},
        actor: { kind: 'runner', id: 'runner-1' },
        run,
        attempt: 1,
      })
    }),
  )

// The row of a task and of each of its runs, by entry and stage. Why not
// by id: the test clock stands still, so ids of one moment sort at random.
const rowsOf = (task: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [row] = yield* database.query(
      `select state, reason, stage, course, visits, verdicts, rounds
         from tasks where id = $1`,
      [task],
    )
    const runs = yield* database.query(
      `select stage, entry, state, reason, over from runs
        where task = $1 order by entry, stage`,
      [task],
    )
    return { task: row, runs }
  })

const move = (task: string, stage: string, comment?: string) =>
  moveTask({
    task,
    stage,
    ...(comment === undefined ? {} : { comment }),
    writer: 'person',
    actor: alice,
  })

const cancel = (task: string, comment?: string) =>
  cancelTask({
    task,
    ...(comment === undefined ? {} : { comment }),
    writer: 'person',
    actor: alice,
  })

describe('a move', () => {
  it.effect(
    'ends a queued run, appends task.moved and the comment, and queues the run of the stage at once',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          const from = (yield* eventsOf(id)).length
          yield* move(id, 'plan', 'The plan misses the tests.')
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'run.ended',
              payload: { state: 'cancelled', reason: 'moved', active_ms: 0 },
            },
            { type: 'task.moved', payload: { from: 'implement', to: 'plan' } },
            {
              type: 'comment.added',
              payload: { text: 'The plan misses the tests.' },
            },
            { type: 'stage.entered', payload: { stage: 'plan', entry: 2 } },
            {
              type: 'run.queued',
              payload: { stage: 'plan', entry: 2, kind: 'agent' },
            },
          ])
          const { task, runs } = yield* rowsOf(id)
          assert.deepInclude(task, {
            state: 'open',
            stage: 'plan',
            course: 'plan',
            visits: { plan: 2, implement: 1 },
            verdicts: {},
          })
          assert.deepStrictEqual(
            runs.map(({ stage, state, reason, over }) => ({
              stage,
              state,
              reason,
              over,
            })),
            [
              {
                stage: 'implement',
                state: 'cancelled',
                reason: 'moved',
                over: true,
              },
              { stage: 'plan', state: 'succeeded', reason: null, over: true },
              { stage: 'plan', state: 'queued', reason: null, over: false },
            ],
          )
          // A new entry of the stage that the task was at gets a new key.
          const keys = yield* (yield* Database).query(
            `select key from entries where task = $1 and stage = 'plan'`,
            [id],
          )
          assert.strictEqual(new Set(keys.map(({ key }) => key)).size, 2)
        }),
      ),
  )

  it.effect(
    'ends a claimed run and queues the next run only once that one is known to be over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* claim(id, yield* queuedRun(id))
          yield* move(id, 'plan')
          const { task, runs } = yield* rowsOf(id)
          assert.deepInclude(task, { stage: 'plan', visits: { plan: 2 } })
          assert.deepInclude(runs[0], {
            state: 'cancelled',
            reason: 'moved',
            over: false,
          })
          assert.strictEqual(runs.length, 1)
          assert.deepStrictEqual((yield* typesOf(id)).slice(-2), [
            'task.moved',
            'stage.entered',
          ])
          // The walk waits while the run is not known to be over.
          yield* walkTask(id)
          assert.strictEqual((yield* rowsOf(id)).runs.length, 1)
          // Its runner confirms that it is gone.
          const database = yield* Database
          yield* database.query(`update runs set over = true where task = $1`, [
            id,
          ])
          yield* byHand(database, id, 'the run is set over by hand until #7')
          yield* walkTask(id)
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'run.queued',
            payload: { stage: 'plan', entry: 2, kind: 'agent' },
          })
        }),
      ),
  )

  it.effect(
    'refuses a stage that the process does not have and a finished or cancelled task, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const before = (yield* eventsOf(id)).length
          const unknown = yield* Effect.flip(move(id, 'deploy'))
          assert.deepInclude(unknown, {
            _tag: 'TaskRefusedError',
            input: 'stage',
          })
          assert.strictEqual((yield* eventsOf(id)).length, before)
          yield* succeed(id, { plan: 'Add GET /health.' })
          yield* succeed(id, { pr_url: 'https://example.com/acme/api/pull/7' })
          yield* succeed(id, { ok: true, exit_code: 0 })
          const finished = (yield* eventsOf(id)).length
          for (const refused of [move(id, 'plan'), cancel(id)]) {
            assert.deepInclude(yield* Effect.flip(refused), {
              _tag: 'TaskRefusedError',
              input: 'state',
            })
          }
          assert.strictEqual((yield* eventsOf(id)).length, finished)
          const other = yield* createTask(newTask(project))
          yield* cancel(other.id)
          const cancelled = (yield* eventsOf(other.id)).length
          for (const refused of [move(other.id, 'plan'), cancel(other.id)]) {
            assert.deepInclude(yield* Effect.flip(refused), {
              _tag: 'TaskRefusedError',
              input: 'state',
            })
          }
          assert.strictEqual((yield* eventsOf(other.id)).length, cancelled)
        }),
      ),
  )

  it.effect(
    'takes a task to a stage of another start, and the task finishes on its course',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* move(id, 'triage')
          yield* succeed(id, { ok: true, exit_code: 0 })
          assert.deepStrictEqual((yield* typesOf(id)).slice(-4), [
            'run.queued',
            'run.ended',
            'stage.passed',
            'task.finished',
          ])
          assert.deepInclude((yield* rowsOf(id)).task, {
            state: 'finished',
            course: 'triage',
            verdicts: { triage: 'passed' },
          })
        }),
      ),
  )

  it.effect(
    'enters each loop around a stage at round 1, and the stages that it follows from count as passed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          const from = (yield* eventsOf(id)).length
          yield* move(id, 'check')
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from + 2), [
            { type: 'stage.entered', payload: { stage: 'build', entry: 1 } },
            {
              type: 'loop.round_started',
              payload: { loop: 'build', entry: 1, round: 1 },
            },
            { type: 'stage.entered', payload: { stage: 'check', entry: 1 } },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 1, kind: 'action' },
            },
          ])
          assert.deepInclude((yield* rowsOf(id)).task, {
            stage: 'check',
            course: 'check',
            verdicts: { planning: 'passed', implement: 'passed' },
            rounds: { planning: 1, build: 1 },
          })
          yield* succeed(id, { ok: true, exit_code: 0 })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-4, -1), [
            { type: 'stage.passed', payload: { stage: 'check', entry: 1 } },
            { type: 'stage.passed', payload: { stage: 'build', entry: 1 } },
            { type: 'stage.entered', payload: { stage: 'merged', entry: 1 } },
          ])
          assert.strictEqual(events.at(-1)?.type, 'gate.opened')
        }),
      ),
  )

  it.effect(
    'passes the stages before it for one round only: a round that did not pass starts at the first stage of the loop',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          // Two moves into one loop: the second passes what the first
          // entered.
          yield* move(id, 'implement')
          yield* move(id, 'check')
          assert.deepInclude((yield* rowsOf(id)).task, {
            verdicts: { planning: 'passed', implement: 'passed' },
          })
          yield* succeed(id, { ok: false, exit_code: 1 })
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-4), [
            { type: 'stage.not_passed', payload: { stage: 'check', entry: 1 } },
            {
              type: 'loop.round_started',
              payload: { loop: 'build', entry: 2, round: 2 },
            },
            {
              type: 'stage.entered',
              payload: { stage: 'implement', entry: 2 },
            },
            {
              type: 'run.queued',
              payload: { stage: 'implement', entry: 2, kind: 'agent' },
            },
          ])
          assert.deepInclude((yield* rowsOf(id)).task, {
            course: 'build',
            verdicts: { planning: 'passed' },
          })
        }),
      ),
  )

  it.effect('names no stage that the task left when it stood at none', () =>
    withStore(() =>
      Effect.gen(function* () {
        // The start cannot be entered: its `when` cannot be evaluated.
        const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      when: int(task.labels[0]) > 0
      agent: planner
      prompt: Write a short plan.
    triage:
      run: npm run triage
      environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        assert.deepInclude((yield* rowsOf(id)).task, {
          state: 'needs_decision',
          stage: null,
        })
        yield* move(id, 'triage')
        assert.deepInclude(yield* eventsOf(id), {
          type: 'task.moved',
          payload: { to: 'triage' },
        })
      }),
    ),
  )

  it.effect(
    'enters its target and each loop around it whatever their when says',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
    build:
      needs: plan
      when: "'build' in task.labels"
      loop:
        stages:
          check:
            when: int(task.labels[0]) > 0
            run: npm test
            environment: docker-node
`)
          const { id } = yield* createTask(newTask(project))
          const from = (yield* eventsOf(id)).length
          yield* move(id, 'check')
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from + 2), [
            { type: 'stage.entered', payload: { stage: 'build', entry: 1 } },
            {
              type: 'loop.round_started',
              payload: { loop: 'build', entry: 1, round: 1 },
            },
            { type: 'stage.entered', payload: { stage: 'check', entry: 1 } },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 1, kind: 'action' },
            },
          ])
          assert.deepInclude((yield* rowsOf(id)).task, {
            state: 'open',
            stage: 'check',
          })
        }),
      ),
  )

  it.effect(
    'takes on a task that needs a decision, and makes an entry beyond the limit',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: build
  stages:
    build:
      loop:
        max: 10
        stages:
          implement:
            agent: builder
            prompt: Implement the plan.
          check:
            needs: implement
            run: npm test
            environment: docker-node
`)
          const { id } = yield* createTask(newTask(project))
          for (const n of [1, 2, 3, 4, 5]) {
            yield* succeed(id, { note: `round ${n}` })
            yield* succeed(id, { ok: false, exit_code: 1 })
          }
          assert.deepInclude((yield* rowsOf(id)).task, {
            state: 'needs_decision',
            reason: 'max_visits',
          })
          // The entry of a move is the decision of a person.
          yield* move(id, 'implement')
          assert.deepInclude((yield* rowsOf(id)).task, {
            state: 'open',
            reason: null,
            visits: { build: 2, implement: 6, check: 5 },
          })
          // The next entry beyond the limit needs a decision again.
          yield* succeed(id, { note: 'round 6' })
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'task.needs_decision',
            payload: { reason: 'max_visits', stage: 'check' },
          })
        }),
      ),
  )
})

describe('a cancel', () => {
  it.effect(
    'ends the live runs, appends the comment, and task.cancelled is the last event',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const queued = yield* createTask(newTask(project))
          const from = (yield* eventsOf(queued.id)).length
          yield* cancel(queued.id, 'Not needed any more.')
          assert.deepStrictEqual((yield* eventsOf(queued.id)).slice(from), [
            {
              type: 'run.ended',
              payload: {
                state: 'cancelled',
                reason: 'cancelled',
                active_ms: 0,
              },
            },
            {
              type: 'comment.added',
              payload: { text: 'Not needed any more.' },
            },
            { type: 'task.cancelled', payload: {} },
          ])
          const claimed = yield* createTask(newTask(project))
          const run = yield* queuedRun(claimed.id)
          yield* claim(claimed.id, run)
          yield* cancel(claimed.id)
          const { task, runs } = yield* rowsOf(claimed.id)
          assert.deepInclude(task, { state: 'cancelled' })
          assert.deepInclude(runs[0], {
            state: 'cancelled',
            reason: 'cancelled',
            over: false,
          })
          // The runner reports the end of the attempt too late.
          yield* endRun({
            run,
            attempt: 1,
            outcome: { state: 'succeeded', result: { plan: 'Too late.' } },
            activeMs: 10,
          })
          assert.strictEqual(
            (yield* typesOf(claimed.id)).at(-1),
            'task.cancelled',
          )
        }),
      ),
  )
})
