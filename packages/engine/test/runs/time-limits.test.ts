import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask, raiseBudget } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { pauseAttempt } from '../../src/runs/pause.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  chain,
  claimOf,
  eventsOf,
  newTask,
  withProcess,
} from '../helpers/engine.ts'
import { call, report, submit, verifyStopped } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const minutes = (count: number) => count * 60_000

// The fixture with the chain, the budget of a task that `project` names, and
// the budget of a run of the planner that `planner` names, or none.
const applyBudgets = (budgets: { project: string; planner?: string }) =>
  Effect.flatMap(fixtureFiles, (files) => {
    const changed: Readonly<Record<string, string>> = withProcess(files, chain)
    const project = changed['project.yaml'] ?? ''
    const planner = changed['agents/planner.md'] ?? ''
    const ofTask = 'budget: { tokens: 5000000, duration: 6h }'
    const ofRun = 'budget: { duration: 45m, tokens: 2000000 }   # for one run'
    if (!project.includes(ofTask) || !planner.includes(ofRun)) {
      return Effect.die(new Error('the fixture has other budgets'))
    }
    return applyFiles({
      ...changed,
      'project.yaml': project.replace(ofTask, budgets.project),
      'agents/planner.md': planner.replace(ofRun, budgets.planner ?? ''),
    })
  })

const raise = (task: string, durationMs: number) =>
  raiseBudget({ task, durationMs, writer: 'person', actor: alice })

const moveTo = (task: string, stage: string) =>
  moveTask({ task, stage, writer: 'person', actor: alice })

const runRowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, reason, active_ms, time_limit_of, lost_attempts, key
         from runs where id = $1`,
      [run],
    )
    return row
  })

const taskRowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, active_ms from tasks where id = $1',
      [task],
    )
    return row
  })

// The payload of the newest run.spec of the run.
const recordedSpec = (task: string, run: string) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.findLast(
      (event) => event.type === 'run.spec' && event.run === run,
    )?.payload as Record<string, unknown> | undefined
  })

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

describe('the time limit of a run', () => {
  it.effect(
    'is the own limit of an agent run, or what the task has left when that is less, and the spec, run.spec and the run say which',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
            planner: 'budget: { duration: 45m }',
          })
          const { id } = yield* createTask(newTask(project))
          const plan = yield* claimOf(id)
          assert.deepInclude(plan.spec, {
            timeLimitMs: minutes(45),
            timeLimitOf: 'run',
          })
          assert.deepInclude(yield* recordedSpec(id, plan.run), {
            time_limit_ms: minutes(45),
            time_limit_of: 'run',
          })
          assert.deepInclude(yield* runRowOf(plan.run), {
            time_limit_of: 'run',
          })
          yield* submit(plan, { plan: 'Add GET /health.' })
          yield* report(plan, { state: 'succeeded' }, minutes(25))
          const implement = yield* claimOf(id)
          // 60 min less 25 min is less than the 45 min of the builder.
          assert.deepInclude(implement.spec, {
            timeLimitMs: minutes(35),
            timeLimitOf: 'task',
          })
          assert.deepInclude(yield* recordedSpec(id, implement.run), {
            time_limit_ms: minutes(35),
            time_limit_of: 'task',
          })
          assert.deepInclude(yield* runRowOf(implement.run), {
            time_limit_of: 'task',
          })
        }),
      ),
  )

  it.effect(
    'is the limit of the task when what it has left equals the own limit of the run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
            planner: 'budget: { duration: 45m }',
          })
          const { id } = yield* createTask(newTask(project))
          const plan = yield* claimOf(id)
          yield* submit(plan, { plan: 'Add GET /health.' })
          yield* report(plan, { state: 'succeeded' }, minutes(15))
          // 60 min less 15 min are the 45 min of the builder.
          assert.deepInclude((yield* claimOf(id)).spec, {
            timeLimitMs: minutes(45),
            timeLimitOf: 'task',
          })
        }),
      ),
  )

  it.effect(
    'is 2 h for an agent that names no budget, and the timeout for an action',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 6h }',
          })
          const agent = yield* createTask(newTask(project))
          assert.deepInclude((yield* claimOf(agent.id)).spec, {
            timeLimitMs: minutes(120),
            timeLimitOf: 'run',
          })
          const action = yield* createTask(newTask(project))
          yield* moveTo(action.id, 'check')
          // `check` names no timeout, so its command may run 30 min.
          const check = yield* claimOf(action.id)
          assert.deepInclude(check.spec, {
            timeLimitMs: minutes(30),
            timeLimitOf: 'run',
          })
          assert.notProperty(check.spec, 'timeoutMs')
        }),
      ),
  )
})

describe('a stop at the limit of the task', () => {
  it.effect(
    'fails the run, needs budget_time, and a raise runs the entry again with the same key and the whole time of a run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
          })
          const { id } = yield* createTask(newTask(project))
          // The planner has 2 h, and the task 1 h.
          const plan = yield* claimOf(id)
          assert.strictEqual(plan.spec.timeLimitOf, 'task')
          const from = yield* countOf(id)
          yield* report(
            plan,
            { state: 'failed', reason: 'budget_time' },
            minutes(60),
          )
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'run.ended',
              payload: {
                state: 'failed',
                reason: 'budget_time',
                active_ms: minutes(60),
                usage: { tokens: [] },
              },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'budget_time', stage: 'plan' },
            },
          ])
          assert.deepInclude(yield* runRowOf(plan.run), {
            state: 'failed',
            reason: 'budget_time',
            time_limit_of: 'task',
          })
          const folded = yield* foldTask(yield* Database, id)
          assert.strictEqual(folded.activeMs, minutes(60))
          assert.deepInclude(folded.runs[plan.run], {
            state: 'failed',
            reason: 'budget_time',
            activeMs: minutes(60),
            timeLimitOf: 'task',
          })
          const raised = yield* countOf(id)
          yield* raise(id, minutes(240))
          assert.deepStrictEqual((yield* eventsOf(id)).slice(raised), [
            {
              type: 'budget.raised',
              payload: { old_ms: minutes(60), new_ms: minutes(240) },
            },
            {
              type: 'run.queued',
              payload: { stage: 'plan', entry: 1, kind: 'agent' },
            },
          ])
          const again = yield* claimOf(id)
          assert.notStrictEqual(again.run, plan.run)
          assert.strictEqual(
            (yield* runRowOf(again.run))?.key,
            (yield* runRowOf(plan.run))?.key,
          )
          // 3 h are left, and the run has its whole 2 h.
          assert.deepInclude(again.spec, {
            timeLimitMs: minutes(120),
            timeLimitOf: 'run',
          })
        }),
      ),
  )

  it.effect('of an action, which reports timeout, needs budget_time', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyBudgets({
          project: 'budget: { duration: 10m }',
        })
        const { id } = yield* createTask(newTask(project))
        yield* moveTo(id, 'check')
        const check = yield* claimOf(id)
        assert.deepInclude(check.spec, {
          timeLimitMs: minutes(10),
          timeLimitOf: 'task',
        })
        // A runner can count a little less than the limit at which it
        // stopped the run, and the task still needs a decision.
        const from = yield* countOf(id)
        yield* report(
          check,
          { state: 'failed', reason: 'timeout' },
          minutes(10) - 1,
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id)).slice(from).map(({ type }) => type),
          ['run.ended', 'task.needs_decision'],
        )
        assert.deepInclude(yield* taskRowOf(id), {
          state: 'needs_decision',
          reason: 'budget_time',
        })
      }),
    ),
  )
})

describe('a raise while a run works', () => {
  it.effect(
    'runs the entry again when the run stops at the limit that the task had before the raise',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 10m }',
          })
          const { id } = yield* createTask(newTask(project))
          yield* moveTo(id, 'check')
          const check = yield* claimOf(id)
          assert.strictEqual(check.spec.timeLimitOf, 'task')
          yield* raise(id, minutes(30))
          const from = yield* countOf(id)
          yield* report(
            check,
            { state: 'failed', reason: 'timeout' },
            minutes(10),
          )
          // The raise already decided: 20 min are left, and a new run of the
          // entry is queued with the same key.
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'run.ended',
              payload: {
                state: 'failed',
                reason: 'timeout',
                active_ms: minutes(10),
                usage: { tokens: [] },
              },
            },
            {
              type: 'run.queued',
              payload: { stage: 'check', entry: 1, kind: 'action' },
            },
          ])
          const again = yield* claimOf(id)
          assert.strictEqual(
            (yield* runRowOf(again.run))?.key,
            (yield* runRowOf(check.run))?.key,
          )
          assert.deepInclude(again.spec, {
            timeLimitMs: minutes(20),
            timeLimitOf: 'task',
          })
        }),
      ),
  )
})

describe('a stop at the limit of a run', () => {
  it.effect(
    'fails the run and needs run_failed:budget_time for an agent run and run_failed:timeout for an action',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 6h }',
          })
          const agent = yield* createTask(newTask(project))
          const plan = yield* claimOf(agent.id)
          yield* report(
            plan,
            { state: 'failed', reason: 'budget_time' },
            minutes(120),
          )
          assert.deepInclude(yield* taskRowOf(agent.id), {
            state: 'needs_decision',
            reason: 'run_failed:budget_time',
            active_ms: String(minutes(120)),
          })
          assert.deepInclude(
            (yield* foldTask(yield* Database, agent.id)).runs[plan.run],
            { state: 'failed', reason: 'budget_time', timeLimitOf: 'run' },
          )
          const action = yield* createTask(newTask(project))
          yield* moveTo(action.id, 'check')
          const check = yield* claimOf(action.id)
          yield* report(check, { state: 'failed', reason: 'timeout' }, 1000)
          assert.deepInclude(yield* taskRowOf(action.id), {
            state: 'needs_decision',
            reason: 'run_failed:timeout',
          })
        }),
      ),
  )
})

describe('a run that is queued again', () => {
  it.effect(
    'after a lost attempt counts its time for the task, and the next attempt has the whole time of a run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
            planner: 'budget: { duration: 45m }',
          })
          const { id } = yield* createTask(newTask(project))
          const first = yield* claimOf(id)
          yield* heartbeat({
            attempts: [
              { run: first.run, attempt: first.attempt, activeMs: minutes(10) },
            ],
          })
          yield* runnerGone('runner-1')
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'open',
            active_ms: String(minutes(10)),
          })
          // 50 min are left, and the run has its whole 45 min.
          yield* verifyStopped(first)
          const second = yield* claimOf(id)
          assert.strictEqual(second.run, first.run)
          assert.deepInclude(second.spec, {
            timeLimitMs: minutes(45),
            timeLimitOf: 'run',
          })
        }),
      ),
  )

  it.effect(
    'is not queued after a lost attempt that used up the limit of the task: it fails with budget_time, and a raise queues a new run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
          })
          const { id } = yield* createTask(newTask(project))
          const lost = yield* claimOf(id)
          yield* heartbeat({
            attempts: [
              { run: lost.run, attempt: lost.attempt, activeMs: minutes(60) },
            ],
          })
          const from = yield* countOf(id)
          yield* runnerGone('runner-1')
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'run.lease_expired',
              payload: {
                runner: 'runner-1',
                reason: 'runner_gone',
                outcome: 'failed',
                active_ms: minutes(60),
                usage: { tokens: [] },
              },
            },
            {
              type: 'run.ended',
              payload: { state: 'failed', reason: 'budget_time', active_ms: 0 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'budget_time', stage: 'plan' },
            },
          ])
          assert.deepInclude(yield* runRowOf(lost.run), {
            state: 'failed',
            reason: 'budget_time',
            time_limit_of: 'task',
            lost_attempts: 1,
            active_ms: String(minutes(60)),
          })
          assert.deepInclude(
            (yield* foldTask(yield* Database, id)).runs[lost.run],
            { state: 'failed', reason: 'budget_time', timeLimitOf: 'task' },
          )
          yield* raise(id, minutes(90))
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'run.queued',
            payload: { stage: 'plan', entry: 1, kind: 'agent' },
          })
        }),
      ),
  )

  it.effect(
    'is not queued after a give-back that used up the limit of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
          })
          const { id } = yield* createTask(newTask(project))
          const held = yield* claimOf(id)
          const from = yield* countOf(id)
          yield* giveBack({
            run: held.run,
            attempt: held.attempt,
            activeMs: minutes(60),
          })
          assert.deepStrictEqual(
            (yield* eventsOf(id)).slice(from).map(({ type }) => type),
            ['run.released', 'run.ended', 'task.needs_decision'],
          )
          assert.deepStrictEqual((yield* eventsOf(id)).slice(-2), [
            {
              type: 'run.ended',
              payload: { state: 'failed', reason: 'budget_time', active_ms: 0 },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'budget_time', stage: 'plan' },
            },
          ])
          assert.deepInclude(yield* runRowOf(held.run), {
            state: 'failed',
            reason: 'budget_time',
            time_limit_of: 'task',
          })
        }),
      ),
  )

  it.effect(
    'is not tried again after an attempt that could not run and used up the limit of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyBudgets({
            project: 'budget: { duration: 1h }',
          })
          const { id } = yield* createTask(newTask(project))
          const held = yield* claimOf(id)
          const usage = { tokens: [{ model: 'opus', kind: 'input', count: 7 }] }
          yield* appendEvents({
            run: held.run,
            attempt: held.attempt,
            key: 'usage',
            events: [{ type: 'usage', payload: usage }],
          })
          const from = yield* countOf(id)
          const reply = yield* report(
            held,
            { state: 'failed', reason: 'could_not_run' },
            minutes(60),
          )
          assert.deepStrictEqual(reply, { queued: false })
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'run.ended',
              payload: {
                state: 'failed',
                reason: 'budget_time',
                active_ms: minutes(60),
                usage,
              },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'budget_time', stage: 'plan' },
            },
          ])
          assert.deepInclude(yield* runRowOf(held.run), {
            state: 'failed',
            reason: 'budget_time',
            time_limit_of: 'task',
          })
          const folded = yield* foldTask(yield* Database, id)
          assert.deepInclude(folded.runs[held.run], { timeLimitOf: 'task' })
          assert.strictEqual(folded.usage.attempts[0]?.coverage, 'complete')
        }),
      ),
  )
})

describe('a paused run', () => {
  // A task whose run of `plan` asked one question and was paused after
  // `activeMs`, and then got its answer.
  const pausedAfter = (activeMs: number) =>
    Effect.gen(function* () {
      const { project } = yield* applyBudgets({
        project: 'budget: { duration: 1h }',
        planner: 'budget: { duration: 45m }',
      })
      const { id } = yield* createTask(newTask(project))
      const plan = yield* claimOf(id)
      yield* call(plan, 'ask', { questions: [{ text: 'Which port?' }] })
      yield* pauseAttempt({ ...plan, activeMs, reason: 'warm_period' })
      yield* answerQuestion({
        task: id,
        question: 1,
        text: '8080.',
        writer: 'person',
        actor: alice,
      })
      return { id, plan }
    })

  it.effect(
    'gets the whole time of a run for its next attempt, bounded by what the task has left',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, plan } = yield* pausedAfter(minutes(10))
          const next = yield* claimOf(id)
          assert.deepInclude(next, { run: plan.run, attempt: 2 })
          assert.deepInclude(next.spec, {
            timeLimitMs: minutes(45),
            timeLimitOf: 'run',
          })
        }),
      ),
  )

  it.effect(
    'that is queued again while its task has no time left fails with budget_time',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, plan } = yield* pausedAfter(minutes(60))
          assert.deepInclude(yield* runRowOf(plan.run), {
            state: 'failed',
            reason: 'budget_time',
            time_limit_of: 'task',
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'needs_decision',
            reason: 'budget_time',
          })
        }),
      ),
  )
})
