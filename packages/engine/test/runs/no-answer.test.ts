import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { claimRun } from '../../src/runs/claim.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { endAttempt } from '../../src/runs/end.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { endingProxy } from '../helpers/database.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { claim, claimed, passing, report, runner } from '../helpers/runner.ts'
import { withStore } from '../helpers/store.ts'

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, attempt, holder, lost_attempts from runs where id = $1',
      [run],
    )
    return row
  })

describe('a call of a runner that got no answer', () => {
  it.effect.each([
    ['a claim', () => claimRun(runner)],
    [
      'a heartbeat',
      (run: string) =>
        heartbeat({ attempts: [{ run, attempt: 1, activeMs: 1 }] }),
    ],
    [
      'an append',
      (run: string) =>
        appendEvents({
          run,
          attempt: 1,
          key: 'k1',
          events: [{ type: 'agent.message', payload: { text: 'hi' } }],
        }),
    ],
    [
      'a tool call',
      (run: string) =>
        callTool({
          run,
          attempt: 1,
          id: 'call-1',
          tool: 'post_update',
          arguments: { text: 'hi' },
        }),
    ],
    [
      'an end',
      (run: string) =>
        endAttempt({
          run,
          attempt: 1,
          activeMs: 1,
          outcome: { state: 'failed', reason: 'setup_failed' },
        }).pipe(Effect.asVoid),
    ],
    [
      'a give-back',
      (run: string) => giveBack({ run, attempt: 1, activeMs: 1 }),
    ],
    [
      'a confirmation',
      (run: string) => confirmOver({ run, attempt: 1, activeMs: 1 }),
    ],
  ] as const)(
    '%s fails with NoAnswerError after the connection to the database ended',
    ([, call]) =>
      withStore(({ name }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { project } = yield* applyProcess(chain)
            yield* createTask(newTask(project))
            const { run } = yield* claimed
            const proxy = yield* endingProxy(name)
            const lost = yield* Database.connect(proxy.address)
            yield* lost.query('select 1')
            yield* proxy.end
            const request = Effect.gen(function* () {
              yield* call(run)
            })
            const error = yield* Effect.flip(
              Effect.provideService(request, Database, lost),
            )
            assert.instanceOf(error, NoAnswerError)
          }),
        ),
      ),
  )

  it.effect(
    'a claim whose change got no answer fails with NoAnswerError, and passes over no run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          const database = yield* Database
          // The candidates are read, and the change of the first one loses
          // its connection.
          const losing = Database.of({
            query: database.query,
            transaction: () =>
              Effect.fail(
                new NoAnswerError({
                  message: 'Connection terminated unexpectedly',
                  cause: undefined,
                }),
              ),
          })
          const error = yield* Effect.flip(
            claim().pipe(Effect.provideService(Database, losing)),
          )
          assert.instanceOf(error, NoAnswerError)
          assert.deepInclude(yield* claimed, { attempt: 1 })
        }),
      ),
  )
})

describe('a call of a runner that is repeated after it went through', () => {
  it.effect(
    'an end is refused, and the confirmation answers no for held and yes for keep',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
          const before = (yield* eventsOf(id)).length
          assert.deepInclude(
            yield* Effect.flip(
              report(attempt, { state: 'failed', reason: 'setup_failed' }),
            ),
            { _tag: 'AttemptRefusedError', why: 'ended' },
          )
          assert.deepStrictEqual(
            yield* confirmOver({ ...attempt, activeMs: 1000 }),
            { held: false, keep: true },
          )
          assert.strictEqual((yield* eventsOf(id)).length, before)
        }),
      ),
  )

  it.effect(
    'a give-back is refused, and the confirmation answers no for held and yes for keep',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const back = { ...attempt, activeMs: 1000 }
          yield* giveBack(back)
          const before = (yield* eventsOf(id)).length
          assert.deepInclude(yield* Effect.flip(giveBack(back)), {
            _tag: 'AttemptRefusedError',
            why: 'ended',
          })
          assert.deepStrictEqual(yield* confirmOver(back), {
            held: false,
            keep: true,
          })
          assert.strictEqual((yield* eventsOf(id)).length, before)
        }),
      ),
  )

  it.effect(
    'a claim is a new claim, and the attempt of the first one runs out at its deadline as a lost attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          yield* createTask(newTask(project))
          const first = yield* claimed
          const id = first.task
          // The answer to the first claim was lost, and the runner repeats it.
          const repeated = yield* claimed
          assert.notStrictEqual(repeated.run, first.run)
          assert.strictEqual(yield* claim(), undefined)
          yield* passing('60 seconds')
          assert.deepInclude(
            (yield* readThread(yield* Database, id)).find(
              ({ type }) => type === 'run.lease_expired',
            ),
            { attempt: 1 },
          )
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'queued',
            holder: null,
            lost_attempts: 1,
          })
          assert.deepInclude(yield* claimed, { run: first.run, attempt: 2 })
        }),
      ),
  )
})
