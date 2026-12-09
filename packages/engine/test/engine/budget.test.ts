import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask, moveTask, raiseBudget } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import {
  chain,
  eventsOf,
  newTask,
  succeed,
  withProcess,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// The fixture with the chain and another budget of a task.
const applyBudget = (budget: string) =>
  Effect.flatMap(fixtureFiles, (files) => {
    const changed = withProcess(files, chain)
    const project = changed['project.yaml']
    const written = 'budget: { tokens: 5000000, duration: 6h }'
    if (!project.includes(written)) {
      return Effect.die(new Error('the fixture has another budget'))
    }
    return applyFiles({
      ...changed,
      'project.yaml': project.replace(written, budget),
    })
  })

const raise = (task: string, durationMs: number, comment?: string) =>
  raiseBudget({
    task,
    durationMs,
    ...(comment === undefined ? {} : { comment }),
    writer: 'person',
    actor: alice,
  })

const rowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, active_ms, time_limit_ms from tasks where id = $1',
      [task],
    )
    return row
  })

describe('a time budget', () => {
  it.effect(
    'needs a decision before a run once it is used up, and a raise queues the run that waited',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudget('budget: { duration: 2s }')
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' }, 1500)
          // 1.5 s of 2 s: the run of implement is queued.
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'run.queued',
            payload: { stage: 'implement', entry: 1, kind: 'agent' },
          })
          yield* succeed(
            id,
            { pr_url: 'https://example.com/acme/api/pull/7' },
            1000,
          )
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-2), [
            { type: 'stage.entered', payload: { stage: 'check', entry: 1 } },
            {
              type: 'task.needs_decision',
              payload: { reason: 'budget_time', stage: 'check' },
            },
          ])
          const from = (yield* eventsOf(id)).length
          yield* raise(id, 5000, 'One more check.')
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            { type: 'budget.raised', payload: { old_ms: 2000, new_ms: 5000 } },
            { type: 'comment.added', payload: { text: 'One more check.' } },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 1, kind: 'action' },
            },
          ])
          assert.deepInclude(yield* rowOf(id), {
            state: 'open',
            reason: null,
            time_limit_ms: '5000',
          })
        }),
      ),
  )

  it.effect(
    'is raised only above the time that is used, and only for a task that is not over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudget('budget: { duration: 2s }')
          // A task that needs a decision for another reason keeps it.
          const failed = yield* createTask(newTask(project))
          yield* moveTask({
            task: failed.id,
            stage: 'check',
            writer: 'person',
            actor: alice,
          })
          yield* succeed(failed.id, { ok: false, exit_code: 1 }, 10)
          yield* raise(failed.id, 60_000)
          assert.deepInclude(yield* rowOf(failed.id), {
            state: 'needs_decision',
            reason: 'not_passed',
            time_limit_ms: '60000',
          })
          // A finished task and a cancelled one are refused.
          const finished = yield* createTask(newTask(project))
          yield* moveTask({
            task: finished.id,
            stage: 'triage',
            writer: 'person',
            actor: alice,
          })
          yield* succeed(finished.id, { ok: true, exit_code: 0 }, 10)
          const cancelled = yield* createTask(newTask(project))
          yield* cancelTask({
            task: cancelled.id,
            writer: 'person',
            actor: alice,
          })
          for (const task of [finished.id, cancelled.id]) {
            assert.deepInclude(yield* Effect.flip(raise(task, 60_000)), {
              _tag: 'TaskRefusedError',
              input: 'state',
            })
          }
          // Why last: the open task goes on to a next run, which a claim
          // would take before the run of a newer task.
          const open = yield* createTask(newTask(project))
          yield* succeed(open.id, { plan: 'Add GET /health.' }, 1500)
          const before = (yield* eventsOf(open.id)).length
          for (const value of [1500, 1000, 2500.5]) {
            assert.deepInclude(yield* Effect.flip(raise(open.id, value)), {
              _tag: 'TaskRefusedError',
              input: 'duration',
            })
          }
          assert.strictEqual((yield* eventsOf(open.id)).length, before)
          // An open task keeps its state, and nothing else happens.
          yield* raise(open.id, 3000)
          assert.deepStrictEqual((yield* eventsOf(open.id)).slice(before), [
            { type: 'budget.raised', payload: { old_ms: 2000, new_ms: 3000 } },
          ])
        }),
      ),
  )

  it.effect('is no limit when the project declares no duration', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyBudget('budget: { tokens: 5000000 }')
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Add GET /health.' }, 10 * 3_600_000)
        assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
          type: 'run.queued',
          payload: { stage: 'implement', entry: 1, kind: 'agent' },
        })
      }),
    ),
  )
})
