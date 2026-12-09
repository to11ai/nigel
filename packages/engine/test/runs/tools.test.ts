import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// An agent stage that declares no result, and an action after it.
const plain = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
    check:
      needs: plan
      run: npm test
      environment: docker-node
`

const planner = { kind: 'agent', id: 'planner' } as const

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, reason, result, holder, over, lost_attempts
         from runs where id = $1`,
      [run],
    )
    return row
  })

const taskRowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, results from tasks where id = $1',
      [task],
    )
    return row
  })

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

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

// A task of the chain whose run of `plan` the runner has claimed.
const claimedPlan = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  return { task: id, attempt: yield* claimed }
})

describe('submit_result', () => {
  it.effect(
    'keeps a valid result, appends result.submitted as the agent, and tells the agent to end its turn',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const from = yield* countOf(task)
          const reply = yield* submit(attempt, { plan: 'Add GET /health.' })
          assert.deepStrictEqual(reply, {
            ok: true,
            message:
              'The result is kept. End your turn. A later valid result would take its place.',
          })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'result.submitted',
              payload: { stage: 'plan', result: { plan: 'Add GET /health.' } },
              actor: planner,
              trust: 'agent',
              run: attempt.run,
              attempt: 1,
            },
          ])
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'running',
            result: { plan: 'Add GET /health.' },
          })
        }),
      ),
  )

  it.effect(
    'ends a run that reports succeeded with the newest kept result, at the level agent',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* submit(attempt, { plan: 'first' })
          yield* submit(attempt, { plan: 'second' })
          const from = yield* countOf(task)
          yield* report(attempt, { state: 'succeeded' })
          const [ended] = yield* writtenFrom(task, from)
          assert.deepInclude(ended, { type: 'run.ended', trust: 'agent' })
          assert.deepInclude(ended?.payload, {
            state: 'succeeded',
            result: { plan: 'second' },
          })
          assert.deepInclude(yield* taskRowOf(task), {
            stage: 'implement',
            results: { plan: { plan: 'second' } },
          })
        }),
      ),
  )

  it.effect(
    'refuses a result that fails a check with its errors, in the order of the checks',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const long = 'a'.repeat(256 * 1024)
          const cases = [
            // Too large, with an unsafe number and no plan: only the size.
            {
              result: { note: long, big: 2 ** 53 },
              errors: [
                {
                  path: '/',
                  message:
                    'the result is larger than 256 KB; put a long text into a file that you push',
                },
              ],
            },
            // An unsafe number that does not fit the schema: only the number.
            {
              result: { plan: 2 ** 53 },
              errors: [
                {
                  path: '/plan',
                  message:
                    'the number is not the same in every language; write it as text',
                },
              ],
            },
            {
              result: { plan: 7 },
              errors: [{ path: '/plan', message: 'must be string' }],
            },
          ]
          for (const one of cases) {
            const { id } = yield* createTask(newTask(project))
            const attempt = yield* claimed
            const from = yield* countOf(id)
            const reply = yield* submit(attempt, one.result)
            assert.deepStrictEqual(reply, {
              ok: false,
              fault: 'result_invalid',
              message: 'The result does not fit. Fix it and hand it in again.',
              errors: one.errors,
            })
            assert.deepStrictEqual(yield* writtenFrom(id, from), [
              {
                type: 'result.rejected',
                payload: { errors: one.errors },
                actor: planner,
                trust: 'agent',
                run: attempt.run,
                attempt: 1,
              },
            ])
            assert.deepInclude(yield* rowOf(attempt.run), {
              state: 'running',
              result: null,
            })
          }
        }),
      ),
  )

  it.effect(
    'takes an object without fields when the stage declares no result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plain)
          yield* createTask(newTask(project))
          const attempt = yield* claimed
          const refused = yield* submit(attempt, { plan: 'x' })
          assert.deepInclude(refused, { ok: false, fault: 'result_invalid' })
          assert.strictEqual(
            (refused as { errors: ReadonlyArray<{ path: string }> }).errors[0]
              ?.path,
            '/',
          )
          assert.deepInclude(yield* submit(attempt, []), { ok: false })
          assert.deepInclude(yield* submit(attempt, {}), { ok: true })
        }),
      ),
  )

  it.effect(
    'fails the run with the third refused result over its attempts, and refuses every later write of the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: first } = yield* claimedPlan
          yield* submit(first, { plan: 1 })
          yield* submit(first, { plan: 2 })
          // The lease runs out, and a second attempt runs the stage again.
          yield* passing('1 minute')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          const from = yield* countOf(task)
          const reply = yield* submit(second, { plan: 3 }, 'third')
          assert.deepStrictEqual(reply, {
            ok: false,
            fault: 'result_invalid',
            message:
              'The result does not fit. This was the third refused result of the run, and the run failed.',
            errors: [{ path: '/plan', message: 'must be string' }],
          })
          const written = yield* writtenFrom(task, from)
          assert.deepStrictEqual(
            written.map(({ type, actor, trust, attempt }) => ({
              type,
              actor,
              trust,
              attempt,
            })),
            [
              {
                type: 'result.rejected',
                actor: planner,
                trust: 'agent',
                attempt: 2,
              },
              {
                type: 'run.ended',
                actor: { kind: 'engine', id: 'engine' },
                trust: 'agent',
                attempt: 2,
              },
              {
                type: 'task.needs_decision',
                actor: { kind: 'engine', id: 'engine' },
                trust: 'external',
                attempt: undefined,
              },
            ],
          )
          // The attempt keeps its usage until its runner confirms the end.
          assert.deepInclude(written[1]?.payload, {
            state: 'failed',
            reason: 'result_invalid',
            active_ms: 0,
          })
          assert.notProperty(written[1]?.payload, 'usage')
          assert.deepInclude(yield* taskRowOf(task), {
            state: 'needs_decision',
            reason: 'run_failed:result_invalid',
          })
          // The runner still holds the attempt: the run is not yet over.
          assert.deepInclude(yield* rowOf(second.run), {
            state: 'failed',
            reason: 'result_invalid',
            holder: 'runner-1',
            over: false,
          })
          const before = yield* countOf(task)
          for (const write of [
            submit(second, { plan: 'fits now' }),
            report(second, { state: 'succeeded' }),
          ]) {
            assert.deepInclude(yield* Effect.flip(write), {
              _tag: 'AttemptRefusedError',
              why: 'ended',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // A repeat of the call that failed the run is no later write: it
          // gives the kept reply.
          assert.deepStrictEqual(
            yield* submit(second, { plan: 3 }, 'third'),
            reply,
          )
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a valid result above the limit of a run, appends nothing and keeps the newest one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          for (let n = 1; n <= 20; n++) {
            assert.deepInclude(yield* submit(attempt, { plan: `plan ${n}` }), {
              ok: true,
            })
          }
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'plan 21' }, 'over'),
            {
              ok: false,
              fault: 'limit',
              message:
                'A run hands in at most 20 valid results, and the newest one is kept. End your turn.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'running',
            result: { plan: 'plan 20' },
          })
          // Nothing was kept under the id, so a repeat is answered anew.
          assert.deepInclude(yield* submit(attempt, { plan: 'x' }, 'over'), {
            fault: 'limit',
          })
          yield* report(attempt, { state: 'succeeded' })
          assert.deepInclude(yield* taskRowOf(task), {
            results: { plan: { plan: 'plan 20' } },
          })
        }),
      ),
  )

  it.effect('goes through the fence of the attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedPlan
        yield* moveTask({ task, stage: 'plan', writer: 'person', actor: alice })
        const before = yield* countOf(task)
        assert.deepInclude(
          yield* Effect.flip(submit(attempt, { plan: 'late' })),
          { _tag: 'AttemptRefusedError', why: 'ended' },
        )
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )
})

describe('a tool call', () => {
  it.effect(
    'repeated with its id gives the kept reply and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const kept = yield* submit(attempt, { plan: 'first' }, 'call-1')
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'other' }, 'call-1'),
            kept,
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepInclude(yield* rowOf(attempt.run), {
            result: { plan: 'first' },
          })

          const refused = yield* submit(attempt, { plan: 1 }, 'call-2')
          const after = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'fits' }, 'call-2'),
            refused,
          )
          assert.strictEqual(yield* countOf(task), after)
          // The errors of a kept refusal are read from its result.rejected,
          // so a removal takes them from the reply too.
          const rejected = (yield* readThread(yield* Database, task)).findLast(
            ({ type }) => type === 'result.rejected',
          )
          yield* removePayload(
            task,
            rejected?.cursor ?? '',
            'A path names a secret.',
            alice,
          )
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'fits' }, 'call-2'),
            { ...refused, errors: [] } as typeof refused,
          )
        }),
      ),
  )

  it.effect(
    'refuses an unknown tool and arguments that do not fit, appends nothing and keeps nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const before = yield* countOf(task)
          const call = (tool: string, args: unknown) =>
            callTool({
              run: attempt.run,
              attempt: attempt.attempt,
              id: 'call-1',
              tool,
              arguments: args,
            })
          assert.deepStrictEqual(yield* call('submit_answer', {}), {
            ok: false,
            fault: 'unknown_tool',
            message: 'nigel has no tool submit_answer',
          })
          for (const args of [
            undefined,
            [],
            { plan: 'x' },
            { result: { plan: 'x' }, more: 1 },
          ]) {
            assert.deepStrictEqual(yield* call('submit_result', args), {
              ok: false,
              fault: 'arguments',
              message:
                'submit_result takes one argument, result, which holds the result',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // Nothing was kept under the id, so the call is carried out.
          assert.deepInclude(
            yield* call('submit_result', { result: { plan: 'x' } }),
            { ok: true },
          )
          assert.strictEqual(yield* countOf(task), before + 1)
        }),
      ),
  )

  it.effect('refuses a call without an id, and writes nothing', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedPlan
        const before = yield* countOf(task)
        assert.deepInclude(
          yield* Effect.flip(
            callTool({
              run: attempt.run,
              attempt: attempt.attempt,
              id: '',
              tool: 'submit_result',
              arguments: { result: { plan: 'x' } },
            }),
          ),
          { _tag: 'RunnerInputError', input: 'id' },
        )
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )
})

describe('the fold of a run with results', () => {
  it.effect(
    'gives no result after a removal of result.submitted, also when run.ended holds the same result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* submit(attempt, { plan: 'A secret plan.' })
          yield* report(attempt, { state: 'succeeded' })
          const submitted = (yield* readThread(yield* Database, task)).find(
            ({ type }) => type === 'result.submitted',
          )
          yield* removePayload(
            task,
            submitted?.cursor ?? '',
            'A secret.',
            alice,
          )
          const folded = yield* foldTask(yield* Database, task)
          assert.isNull(folded.runs[attempt.run]?.result)
          assert.notProperty(folded.results, 'plan')
          assert.deepInclude(yield* rowOf(attempt.run), { result: null })
        }),
      ),
  )

  it.effect(
    'gives a run that its runner reports failed with result_invalid as over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* report(attempt, { state: 'failed', reason: 'result_invalid' })
          const { runs } = yield* foldTask(yield* Database, task)
          assert.deepInclude(runs[attempt.run], { holder: null, over: true })
          assert.deepInclude(yield* rowOf(attempt.run), {
            holder: null,
            over: true,
          })
        }),
      ),
  )

  it.effect(
    'gives the result and the reason of a run after a refused and after a valid result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const database = yield* Database
          const runOf = () =>
            Effect.map(
              foldTask(database, task),
              ({ runs }) => runs[attempt.run],
            )
          yield* submit(attempt, { plan: 1 })
          assert.deepInclude(yield* runOf(), {
            state: 'running',
            result: null,
            reason: null,
          })
          yield* submit(attempt, { plan: 'kept' })
          assert.deepInclude(yield* runOf(), {
            state: 'running',
            result: { plan: 'kept' },
            reason: null,
          })
          yield* submit(attempt, { plan: 2 })
          yield* submit(attempt, { plan: 3 })
          // The third refusal fails the run, also after a valid result.
          assert.deepInclude(yield* runOf(), {
            state: 'failed',
            result: null,
            reason: 'result_invalid',
            holder: 'runner-1',
            over: false,
          })
        }),
      ),
  )
})
