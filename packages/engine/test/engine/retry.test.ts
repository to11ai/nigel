import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { workStep } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { inspectTask } from '../../src/engine/inspection.ts'
import { cancelTask, raiseBudget } from '../../src/engine/move.ts'
import { handInResult, retryTask } from '../../src/engine/retry.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, claimOf, newTask, succeed } from '../helpers/engine.ts'
import { claim, claimed, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// An agent stage, an action with a result schema after it, and two more
// starts: an action without a schema, and an agent stage whose condition
// cannot be evaluated for a plan that is no number.
const process = `process:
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
    measure:
      needs: plan
      run: npm run measure
      environment: docker-node
      result:
        type: object
        required: [score]
        properties:
          score: { type: integer }
    triage:
      run: npm run triage
      environment: docker-node
    count:
      agent: planner
      prompt: Count.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
      passes: int(result.plan) > 0
`

// Why the clock moves first: the walk reads the newest run of an entry by
// its id, which sorts by the time it was made, and an owner acts after the
// run failed.
const later = TestClock.adjust('1 second')

const retry = Effect.fnUntraced(function* (task: string, comment?: string) {
  yield* later
  const { failure } = yield* inspectTask({ task })
  return yield* retryTask({
    task,
    failure: failure ?? 'stale',
    ...(comment === undefined ? {} : { comment }),
    writer: 'person',
    actor: alice,
  })
})

const handIn = (
  task: string,
  stage: string,
  result: unknown,
  comment = 'Found in the CI log of the branch.',
) =>
  Effect.andThen(
    later,
    handInResult({ task, stage, result, comment, actor: alice }),
  )

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events
      .slice(from)
      .map(({ type, payload, actor, trust, run, attempt }) => ({
        type,
        payload,
        actor,
        trust,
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

const taskOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage from tasks where id = $1',
      [task],
    )
    return row
  })

const runOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select stage, entry, key, state, reason, result, attempt, holder, over
         from runs where id = $1`,
      [run],
    )
    return row
  })

// A task whose run at its start failed with `setup_failed`. It needs a
// decision with `run_failed:setup_failed`.
const failedAt = (start?: string) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(process)
    const { id } = yield* createTask(
      newTask(project, start === undefined ? {} : { start }),
    )
    const attempt = yield* claimOf(id)
    yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
    assert.deepInclude(yield* taskOf(id), {
      state: 'needs_decision',
      reason: 'run_failed:setup_failed',
    })
    return { project, task: id, run: attempt.run }
  })

// Runs the change and gives the input that refused it, after it checks
// that the change wrote nothing.
const refusal = <A, E, R>(task: string, change: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const before = yield* countOf(task)
    const error = yield* Effect.flip(change)
    assert.strictEqual(yield* countOf(task), before)
    if (!(error instanceof TaskRefusedError)) {
      return assert.fail(`the change failed with ${String(error)}`)
    }
    return error
  })

describe('a retry by an owner', () => {
  it.effect(
    'after a failed run appends task.retried and the comment, sets the task open and queues a new run of the entry with its key',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const failed = yield* failedAt()
          const from = yield* countOf(failed.task)
          yield* retry(failed.task, 'The runner had no network.')
          const written = yield* writtenFrom(failed.task, from)
          const queued = written.at(-1)?.run ?? ''
          assert.deepStrictEqual(
            written.map(({ type, payload, actor, run }) => ({
              type,
              payload,
              actor,
              run,
            })),
            [
              {
                type: 'task.retried',
                payload: { run: failed.run },
                actor: alice,
                run: undefined,
              },
              {
                type: 'comment.added',
                payload: { text: 'The runner had no network.' },
                actor: alice,
                run: undefined,
              },
              {
                type: 'run.queued',
                payload: { stage: 'plan', entry: 1, kind: 'agent' },
                actor: { kind: 'engine', id: 'engine' },
                run: queued,
              },
            ],
          )
          assert.notStrictEqual(queued, failed.run)
          assert.deepInclude(yield* taskOf(failed.task), {
            state: 'open',
            reason: null,
            stage: 'plan',
          })
          const old = yield* runOf(failed.run)
          assert.deepInclude(yield* runOf(queued), {
            stage: 'plan',
            entry: 1,
            key: old?.key,
            state: 'queued',
          })
          const folded = yield* foldTask(yield* Database, failed.task)
          assert.strictEqual(folded.state, 'open')
          assert.isTrue(folded.runs[failed.run]?.retried)
          assert.isFalse(folded.runs[queued]?.retried)
          // The new run is claimed, and its result takes the task on.
          yield* succeed(failed.task, { plan: 'Add GET /health.' })
          assert.deepInclude(yield* taskOf(failed.task), {
            state: 'open',
            stage: 'measure',
          })
        }),
      ),
  )

  it.effect(
    'checks the budget of the task first, and a raise then queues the new run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id } = yield* createTask(newTask(project))
          yield* raiseBudget({
            task: id,
            durationMs: 1000,
            writer: 'person',
            actor: alice,
          })
          const attempt = yield* claimOf(id)
          yield* report(
            attempt,
            { state: 'failed', reason: 'setup_failed' },
            1000,
          )
          const from = yield* countOf(id)
          yield* retry(id)
          assert.deepStrictEqual(
            (yield* writtenFrom(id, from)).map(({ type, payload }) => ({
              type,
              payload,
            })),
            [
              { type: 'task.retried', payload: { run: attempt.run } },
              {
                type: 'task.needs_decision',
                payload: { reason: 'budget_time', stage: 'plan' },
              },
            ],
          )
          const raised = yield* countOf(id)
          yield* raiseBudget({
            task: id,
            durationMs: 5000,
            writer: 'person',
            actor: alice,
          })
          assert.deepStrictEqual(
            (yield* writtenFrom(id, raised)).map(({ type }) => type),
            ['budget.raised', 'run.queued'],
          )
        }),
      ),
  )

  it.effect(
    'after a third refused result queues the new run only when the failed run is over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimOf(id)
          for (const plan of [1, 2, 3]) yield* submit(attempt, { plan })
          assert.deepInclude(yield* taskOf(id), {
            reason: 'run_failed:result_invalid',
          })
          const from = yield* countOf(id)
          yield* retry(id)
          assert.deepStrictEqual(
            (yield* writtenFrom(id, from)).map(({ type }) => type),
            ['task.retried'],
          )
          assert.deepInclude(yield* taskOf(id), { state: 'open' })
          assert.isUndefined(yield* claim())
          const over = yield* countOf(id)
          yield* confirmOver({
            run: attempt.run,
            attempt: attempt.attempt,
            activeMs: 2000,
          })
          const written = yield* writtenFrom(id, over)
          assert.deepStrictEqual(
            written.map(({ type }) => type),
            ['run.over', 'run.queued'],
          )
          assert.notStrictEqual(written.at(-1)?.run, attempt.run)
        }),
      ),
  )

  it.effect(
    'after engine_fault arms the failed background actions and queues no run',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const needed = yield* createTask(
            newTask(project, { start: 'triage' }),
          )
          const blocked = yield* createTask(
            newTask(project, { needs: [needed.id] }),
          )
          yield* succeed(needed.id, { ok: true, exit_code: 0 })
          // The walk after the unblock cannot read the definition.
          yield* owner.query('revoke select on definitions from nigel_app')
          for (let attempt = 1; attempt <= 8; attempt++) {
            yield* workStep
            yield* TestClock.adjust('11 minutes')
          }
          yield* owner.query('grant select on definitions to nigel_app')
          assert.deepInclude(yield* taskOf(blocked.id), {
            state: 'needs_decision',
            reason: 'engine_fault',
          })
          const from = yield* countOf(blocked.id)
          yield* retry(blocked.id)
          assert.deepStrictEqual(
            (yield* writtenFrom(blocked.id, from)).map(({ type, payload }) => ({
              type,
              payload,
            })),
            [{ type: 'background.armed', payload: { actions: 1 } }],
          )
          assert.deepInclude(yield* taskOf(blocked.id), { state: 'blocked' })
        }),
      ),
  )

  it.effect(
    'is refused for every other state and reason, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          // A stage that did not pass.
          const triage = yield* createTask(
            newTask(project, { start: 'triage' }),
          )
          yield* succeed(triage.id, { ok: false, exit_code: 1 })
          assert.deepInclude(yield* taskOf(triage.id), { reason: 'not_passed' })
          assert.strictEqual(
            (yield* refusal(triage.id, retry(triage.id))).input,
            'state',
          )
          // A condition that cannot be evaluated: no run failed.
          const count = yield* createTask(newTask(project, { start: 'count' }))
          yield* succeed(count.id, { plan: 'many' })
          assert.deepInclude(yield* taskOf(count.id), {
            reason: 'expression_error',
          })
          assert.strictEqual(
            (yield* refusal(count.id, retry(count.id))).input,
            'state',
          )
          // A claim that stopped for removed content: no run started, and
          // the decision is a move.
          const removed = yield* createTask(newTask(project))
          const created = (yield* readThread(yield* Database, removed.id)).find(
            ({ type }) => type === 'task.created',
          )
          yield* removePayload(
            removed.id,
            created?.cursor ?? '',
            'A secret.',
            alice,
          )
          assert.isUndefined(yield* claim())
          assert.deepInclude(yield* taskOf(removed.id), {
            reason: 'removed_content',
          })
          assert.strictEqual(
            (yield* refusal(removed.id, retry(removed.id))).input,
            'state',
          )
          // An open task, with a queued run, and a cancelled one.
          const open = yield* createTask(newTask(project))
          assert.strictEqual(
            (yield* refusal(open.id, retry(open.id))).input,
            'state',
          )
          yield* cancelTask({ task: open.id, writer: 'person', actor: alice })
          assert.strictEqual(
            (yield* refusal(open.id, retry(open.id))).input,
            'state',
          )
        }),
      ),
  )
})

describe('a result by hand', () => {
  it.effect(
    'for an agent stage becomes a run of the entry without an attempt that succeeded by hand, and the walk judges it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const failed = yield* failedAt()
          const from = yield* countOf(failed.task)
          const result = { plan: 'Add GET /health.' }
          yield* handIn(failed.task, 'plan', result)
          const written = yield* writtenFrom(failed.task, from)
          const run = written[0]?.run ?? ''
          assert.notStrictEqual(run, failed.run)
          assert.deepStrictEqual(
            written.slice(0, 4).map(({ type, payload, actor, trust, run }) => ({
              type,
              payload,
              actor,
              trust,
              run,
            })),
            [
              {
                type: 'run.queued',
                payload: { stage: 'plan', entry: 1, kind: 'agent' },
                actor: alice,
                trust: 'external',
                run,
              },
              {
                type: 'result.submitted',
                payload: { stage: 'plan', result, by_hand: true },
                actor: alice,
                trust: 'person',
                run,
              },
              {
                type: 'run.ended',
                payload: {
                  state: 'succeeded',
                  result,
                  reason: 'by_hand',
                  active_ms: 0,
                },
                actor: alice,
                trust: 'person',
                run,
              },
              {
                type: 'comment.added',
                payload: { text: 'Found in the CI log of the branch.' },
                actor: alice,
                trust: 'person',
                run: undefined,
              },
            ],
          )
          assert.isTrue(written.every(({ attempt }) => attempt === undefined))
          assert.deepStrictEqual(
            written.slice(4).map(({ type, payload }) => ({ type, payload })),
            [
              { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
              {
                type: 'stage.entered',
                payload: { stage: 'measure', entry: 1 },
              },
              {
                type: 'run.queued',
                payload: { stage: 'measure', entry: 1, kind: 'action' },
              },
            ],
          )
          const old = yield* runOf(failed.run)
          assert.deepInclude(yield* runOf(run), {
            stage: 'plan',
            entry: 1,
            key: old?.key,
            state: 'succeeded',
            reason: 'by_hand',
            result,
            attempt: null,
            holder: null,
            over: true,
          })
          // No command runs a second time: the next claim takes the action.
          const next = yield* claimed
          assert.strictEqual(next.kind, 'action')
          const folded = yield* foldTask(yield* Database, failed.task)
          assert.deepStrictEqual(folded.results.plan, result)
        }),
      ),
  )

  it.effect(
    'for an action holds ok and exit_code, and the rest fits its schema only when ok is true',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, { plan: 'Add GET /health.' })
          const attempt = yield* claimOf(id)
          yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
          const unfit = [
            { ok: 'yes', exit_code: 0, score: 1 },
            { ok: true, score: 1 },
            { ok: true, exit_code: 0.5, score: 1 },
            { ok: true, exit_code: 0, score: 'high' },
            [1],
          ]
          for (const result of unfit) {
            const error = yield* refusal(id, handIn(id, 'measure', result))
            assert.strictEqual(error.input, 'result')
            assert.isAbove(error.errors?.length ?? 0, 0)
          }
          // A command that failed holds no file that a check holds to its
          // schema, and the stage does not pass.
          yield* handIn(id, 'measure', { ok: false, exit_code: 2, score: 'x' })
          assert.deepInclude(yield* taskOf(id), {
            state: 'needs_decision',
            reason: 'not_passed',
          })
          const folded = yield* foldTask(yield* Database, id)
          assert.deepStrictEqual(folded.results.measure, {
            ok: false,
            exit_code: 2,
            score: 'x',
          })
        }),
      ),
  )

  it.effect(
    'after a third refused result judges the stage at once, and the next run waits until the failed run is over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimOf(id)
          for (const plan of [1, 2, 3]) yield* submit(attempt, { plan })
          const from = yield* countOf(id)
          yield* handIn(id, 'plan', { plan: 'Add GET /health.' })
          const types = (yield* writtenFrom(id, from)).map(({ type }) => type)
          assert.deepStrictEqual(types.slice(-2), [
            'stage.passed',
            'stage.entered',
          ])
          assert.isUndefined(yield* claim())
          const over = yield* countOf(id)
          yield* confirmOver({
            run: attempt.run,
            attempt: attempt.attempt,
            activeMs: 2000,
          })
          const written = yield* writtenFrom(id, over)
          assert.deepStrictEqual(
            written.map(({ type, payload }) => ({ type, payload })),
            [
              {
                type: 'run.over',
                payload: { way: 'confirmed', active_ms: 2000 },
              },
              {
                type: 'run.queued',
                payload: { stage: 'measure', entry: 1, kind: 'action' },
              },
            ],
          )
          // A repeat of the confirmation queues nothing more.
          const repeated = yield* countOf(id)
          yield* confirmOver({
            run: attempt.run,
            attempt: attempt.attempt,
            activeMs: 2000,
          })
          assert.strictEqual(yield* countOf(id), repeated)
        }),
      ),
  )

  it.effect('of an action that succeeded passes its stage', () =>
    withStore(() =>
      Effect.gen(function* () {
        const failed = yield* failedAt('triage')
        yield* handIn(failed.task, 'triage', { ok: true, exit_code: 0 })
        assert.deepInclude(yield* taskOf(failed.task), { state: 'finished' })
      }),
    ),
  )

  it.effect(
    'is refused for an empty comment, another stage, a result that does not fit and another state, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const failed = yield* failedAt()
          const { task } = failed
          const plan = { plan: 'Add GET /health.' }
          // A task that needs a decision for another reason.
          const count = yield* createTask(
            newTask(failed.project, { start: 'count' }),
          )
          yield* succeed(count.id, { plan: 'many' })
          for (const comment of ['', ' \n\t ']) {
            const error = yield* refusal(
              task,
              handIn(task, 'plan', plan, comment),
            )
            assert.strictEqual(error.input, 'comment')
          }
          for (const stage of ['measure', 'nothing']) {
            const error = yield* refusal(task, handIn(task, stage, plan))
            assert.strictEqual(error.input, 'stage')
          }
          const unfit: ReadonlyArray<[unknown, string]> = [
            [{ plan: 'x'.repeat(256 * 1024) }, '/'],
            [{ plan: 'x', size: 2 ** 60 }, '/size'],
            [{ plan: 3 }, '/plan'],
            [{}, '/'],
          ]
          for (const [result, path] of unfit) {
            const error = yield* refusal(task, handIn(task, 'plan', result))
            assert.strictEqual(error.input, 'result')
            assert.strictEqual(error.errors?.[0]?.path, path)
          }
          // The task is open once a result by hand came.
          yield* handIn(task, 'plan', plan)
          for (const id of [task, count.id]) {
            const error = yield* refusal(id, handIn(id, 'plan', plan))
            assert.strictEqual(error.input, 'state')
          }
        }),
      ),
  )
})
