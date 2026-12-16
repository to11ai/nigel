import { assert, describe, it } from '@effect/vitest'
import { Context, DateTime, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import type { RunSpec } from '../../src/definition/run-spec.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask, inspectUsage } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { answerQuestion, skipQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { checkLeases, runnerGone } from '../../src/runs/leases.ts'
import { pauseAttempt } from '../../src/runs/pause.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import type { TestDatabaseService } from '../helpers/database.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import {
  call,
  claim,
  claimed,
  passing,
  report,
  verifyStopped,
} from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const byAlice = { writer: 'person', actor: alice } as const

// The connections of the test database, for a change by hand.
class TestOwner extends Context.Service<TestOwner, TestDatabaseService>()(
  'test/TestOwner',
) {}
const runner = { kind: 'runner', id: 'runner-1' } as const

// A task of the chain whose run of `plan` the runner claimed, and which
// asked the questions, in one call.
const asking = (...questions: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(chain)
    const { id: task } = yield* createTask(newTask(project))
    const attempt = yield* claimed
    yield* call(attempt, 'ask', {
      questions: questions.map((text) => ({ text })),
    })
    return { task, attempt }
  })

const threadOf = (task: string) =>
  Effect.flatMap(Database, (db) => readThread(db, task))

const countOf = (task: string) =>
  Effect.map(threadOf(task), (events) => events.length)

// The process events of a thread from a position on, with their type, the
// payload without the members of the stream chain, the actor and the
// attempt.
const writtenFrom = (task: string, from: number) =>
  Effect.map(threadOf(task), (events) =>
    events.slice(from).map(({ type, payload, actor, attempt }) => {
      const {
        stream_events: _,
        stream_hash: __,
        ...rest
      } = payload as Record<string, unknown>
      return { type, payload: rest, actor, attempt }
    }),
  )

const runRowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, attempt, holder, deadline, over, active_ms, lost_attempts,
              give_backs, next_try, key, reason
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

const steeringOf = (run: string) =>
  Effect.flatMap(Database, (db) =>
    db.query(
      `select number, kind, delivered_at is not null as delivered
         from steering where run = $1 order by number`,
      [run],
    ),
  )

const promptOf = (attempt: { readonly spec: RunSpec }) =>
  attempt.spec.kind === 'agent' ? attempt.spec.prompt : ''

const paused = (reason: string, activeMs: number) => ({
  type: 'run.paused',
  payload: {
    runner: 'runner-1',
    reason,
    active_ms: activeMs,
    usage: { tokens: [] },
  },
  actor: runner,
  attempt: 1,
})

describe('the report of a pause', () => {
  it.effect(
    'appends run.paused with the reason warm_period for an attempt that waits: the run is paused with no holder, the task waits and counts the active time, and no claim takes the run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          const before = Number((yield* taskRowOf(task))?.active_ms)
          const from = yield* countOf(task)
          yield* pauseAttempt({
            ...attempt,
            activeMs: 2000,
            reason: 'warm_period',
          })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            paused('warm_period', 2000),
          ])
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'paused',
            attempt: 1,
            holder: null,
            deadline: null,
            over: false,
            active_ms: '2000',
          })
          assert.deepInclude(yield* taskRowOf(task), {
            state: 'waiting',
            active_ms: String(before + 2000),
          })
          // The attempt is over: a heartbeat finds it ended.
          assert.deepInclude(
            (yield* heartbeat({
              attempts: [{ ...attempt, activeMs: 2000 }],
            }))[0],
            { alive: false, why: 'ended' },
          )
          assert.isUndefined(yield* claim())
          const folded = yield* foldTask(yield* Database, task)
          assert.deepInclude(folded.runs[attempt.run], {
            state: 'paused',
            holder: null,
          })
          assert.strictEqual(folded.state, 'waiting')
        }),
      ),
  )

  it.effect(
    'names the reason place when a claimed run needs the place of the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          const from = yield* countOf(task)
          yield* pauseAttempt({ ...attempt, activeMs: 0, reason: 'place' })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            paused('place', 0),
          ])
        }),
      ),
  )

  it.effect(
    'is refused with not_waiting for an attempt that does not wait, and the attempt stays alive',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const from = yield* countOf(task)
          assert.deepInclude(
            yield* Effect.flip(
              pauseAttempt({ ...attempt, activeMs: 1, reason: 'warm_period' }),
            ),
            { _tag: 'PauseRefusedError', why: 'not_waiting' },
          )
          assert.strictEqual(yield* countOf(task), from)
          assert.deepInclude(
            (yield* heartbeat({ attempts: [{ ...attempt, activeMs: 1 }] }))[0],
            { alive: true },
          )
          // A run whose answers reached the agent does not wait any more.
          yield* call(attempt, 'ask', { questions: [{ text: 'Which port?' }] })
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          const [beat] = yield* heartbeat({
            attempts: [{ ...attempt, activeMs: 1 }],
          })
          const ids =
            beat?.alive === true
              ? beat.steering.map(({ id }) => ({ id, way: 'next_turn' }))
              : []
          yield* heartbeat({
            attempts: [{ ...attempt, activeMs: 1, confirmed: ids }],
          })
          assert.deepInclude(
            yield* Effect.flip(
              pauseAttempt({ ...attempt, activeMs: 1, reason: 'warm_period' }),
            ),
            { _tag: 'PauseRefusedError', why: 'not_waiting' },
          )
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'running',
          })
        }),
      ),
  )
})

describe('the end of an attempt that waits', () => {
  it.effect(
    'is a pause at a give-back: run.paused with the reason released and no run.released, and no give-back counts',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          const from = yield* countOf(task)
          yield* giveBack({ ...attempt, activeMs: 3000 })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            paused('released', 3000),
          ])
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'paused',
            holder: null,
            give_backs: 0,
          })
        }),
      ),
  )

  it.effect(
    'is a pause at its deadline: run.lease_expired with the outcome paused, and no lost attempt counts',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          yield* heartbeat({ attempts: [{ ...attempt, activeMs: 4000 }] })
          const from = yield* countOf(task)
          yield* passing('2 minutes')
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'run.lease_expired',
              payload: {
                runner: 'runner-1',
                reason: 'deadline',
                outcome: 'paused',
                active_ms: 4000,
                usage: { tokens: [] },
              },
              actor: { kind: 'engine', id: 'engine' },
              attempt: 1,
            },
          ])
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'paused',
            holder: null,
            deadline: null,
            lost_attempts: 0,
            active_ms: '4000',
          })
          const history = yield* inspectUsage({ task })
          assert.deepInclude(history.attempts[0], {
            outcome: 'paused',
            activeMs: 4000,
          })
          assert.strictEqual((yield* taskRowOf(task))?.state, 'waiting')
        }),
      ),
  )

  it.effect(
    'is a pause at once when its runner is gone, and a restart loses no question',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          const from = yield* countOf(task)
          yield* runnerGone('runner-1')
          yield* verifyStopped(attempt)
          assert.deepInclude((yield* writtenFrom(task, from))[0], {
            type: 'run.lease_expired',
            payload: {
              runner: 'runner-1',
              reason: 'runner_gone',
              outcome: 'paused',
              active_ms: 0,
              usage: { tokens: [] },
            },
          })
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'paused',
            lost_attempts: 0,
          })
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          assert.deepInclude(yield* claimed, { run: attempt.run, attempt: 2 })
        }),
      ),
  )
})

describe('a late check of the leases', () => {
  it.effect('gives a waiting attempt its grace before it pauses it', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* asking('Which port?')
        yield* passing('5 seconds')
        const from = yield* countOf(task)
        // The control plane sleeps past the deadline at 60 s.
        yield* TestClock.adjust('2 minutes')
        yield* checkLeases()
        assert.strictEqual(yield* countOf(task), from)
        assert.deepInclude(yield* runRowOf(attempt.run), {
          state: 'waiting',
          holder: 'runner-1',
        })
        assert.deepInclude(
          (yield* heartbeat({ attempts: [{ ...attempt, activeMs: 0 }] }))[0],
          { alive: true },
        )
      }),
    ),
  )
})

describe('an attempt that runs again while its answers are not confirmed', () => {
  // A task whose run asked, got its answer, and was handed the message of
  // the answers, which the runner did not confirm.
  const answered = Effect.gen(function* () {
    const { task, attempt } = yield* asking('Which port?')
    yield* answerQuestion({ task, question: 1, text: '8080.', ...byAlice })
    yield* heartbeat({ attempts: [{ ...attempt, activeMs: 0 }] })
    return { task, attempt }
  })

  it.effect(
    'pauses when an end crosses a redirect and queues both instructions for the next prompt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* answered
          yield* redirectTask({
            run: attempt.run,
            task,
            text: 'Use HTTPS.',
            ...byAlice,
          })
          const from = yield* countOf(task)
          assert.deepStrictEqual(
            yield* report(attempt, { state: 'succeeded' }, 300),
            {
              queued: true,
            },
          )
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            paused('released', 300),
          ])
          const next = yield* claimed
          assert.deepInclude(next, { run: attempt.run, attempt: 2 })
          assert.include(promptOf(next), '8080.')
          assert.include(promptOf(next), 'Use HTTPS.')
        }),
      ),
  )

  it.effect('is paused at a give-back and queued again at once', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* answered
        const from = yield* countOf(task)
        yield* giveBack({ ...attempt, activeMs: 300 })
        assert.deepStrictEqual(yield* writtenFrom(task, from), [
          paused('released', 300),
        ])
        assert.deepInclude(yield* runRowOf(attempt.run), {
          state: 'queued',
          give_backs: 0,
        })
      }),
    ),
  )

  it.effect('is paused at its deadline and queued again at once', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* answered
        const from = yield* countOf(task)
        yield* passing('2 minutes')
        assert.deepInclude((yield* writtenFrom(task, from))[0], {
          type: 'run.lease_expired',
          payload: {
            runner: 'runner-1',
            reason: 'deadline',
            outcome: 'paused',
            active_ms: 0,
            usage: { tokens: [] },
          },
        })
        assert.deepInclude(yield* runRowOf(attempt.run), {
          state: 'queued',
          lost_attempts: 0,
        })
      }),
    ),
  )
})

describe('a pause', () => {
  it.effect(
    'sets back the lost attempts and the give-backs, so a run that lost an attempt before can lose another',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* passing('2 minutes')
          assert.deepInclude(yield* runRowOf(first.run), { lost_attempts: 1 })
          const second = yield* claimed
          yield* giveBack({ ...second, activeMs: 0 })
          const third = yield* claimed
          assert.deepInclude(yield* runRowOf(first.run), {
            lost_attempts: 1,
            give_backs: 1,
          })
          yield* call(third, 'ask', { questions: [{ text: 'Which port?' }] })
          yield* pauseAttempt({ ...third, activeMs: 0, reason: 'warm_period' })
          assert.deepInclude(yield* runRowOf(first.run), {
            lost_attempts: 0,
            give_backs: 0,
          })
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          // Without the pause, this second lost attempt would fail the run.
          yield* claimed
          yield* passing('2 minutes')
          assert.deepInclude(yield* runRowOf(first.run), {
            state: 'queued',
            lost_attempts: 1,
          })
          const folded = yield* foldTask(yield* Database, task)
          assert.deepInclude(folded.runs[first.run], {
            lostAttempts: 1,
            giveBacks: 0,
          })
        }),
      ),
  )

  it.effect(
    'sets back the tries and the window of a run that could not run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* report(first, { state: 'failed', reason: 'could_not_run' }, 0)
          yield* TestClock.adjust('10 seconds')
          const second = yield* claimed
          yield* call(second, 'ask', { questions: [{ text: 'Which port?' }] })
          yield* pauseAttempt({ ...second, activeMs: 0, reason: 'warm_period' })
          // Longer than the window of 30 min since the first such end.
          yield* TestClock.adjust('40 minutes')
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          const third = yield* claimed
          const from = yield* countOf(task)
          yield* report(third, { state: 'failed', reason: 'could_not_run' }, 0)
          // The first pause again: 10 s, and the run is not failed.
          const [retried] = yield* writtenFrom(task, from)
          assert.strictEqual(retried?.type, 'run.retried')
          assert.strictEqual(
            Date.parse(String(retried?.payload.next_try)) -
              DateTime.toEpochMillis(yield* DateTime.now),
            10_000,
          )
          assert.deepInclude(yield* runRowOf(first.run), { state: 'queued' })
        }),
      ),
  )
})

describe('a pause whose run.lease_expired a removal emptied', () => {
  it.effect(
    'still sets back the window of a run that could not run, and the next prompt still says that a session ended while it waited',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* report(first, { state: 'failed', reason: 'could_not_run' }, 0)
          yield* TestClock.adjust('10 seconds')
          const second = yield* claimed
          yield* call(second, 'ask', { questions: [{ text: 'Which port?' }] })
          yield* passing('2 minutes')
          const expired = (yield* threadOf(task)).findLast(
            (event) => event.type === 'run.lease_expired',
          )
          assert.deepInclude(expired?.payload, { outcome: 'paused' })
          yield* removePayload(task, String(expired?.cursor), 'test', alice)
          // Longer than the window of 30 min since the first such end.
          yield* TestClock.adjust('40 minutes')
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          const third = yield* claimed
          assert.include(promptOf(third), 'ended while it waited for answers')
          const from = yield* countOf(task)
          yield* report(third, { state: 'failed', reason: 'could_not_run' }, 0)
          const [retried] = yield* writtenFrom(task, from)
          assert.strictEqual(retried?.type, 'run.retried')
          assert.deepInclude(yield* runRowOf(first.run), { state: 'queued' })
        }),
      ),
  )
})

describe('the last answer of a paused run', () => {
  it.effect(
    'queues the same run again with the same entry and key, writes no steering row, opens the task, and the next prompt says that a session ended while it waited',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?', 'Which host?')
          const { key } = (yield* runRowOf(attempt.run)) as { key: string }
          yield* pauseAttempt({
            ...attempt,
            activeMs: 0,
            reason: 'warm_period',
          })
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          // Not the last open question: the run stays paused.
          assert.deepInclude(yield* runRowOf(attempt.run), { state: 'paused' })
          assert.isUndefined(yield* claim())
          yield* skipQuestion({ task, question: 2, ...byAlice })
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'queued',
            key,
          })
          assert.strictEqual((yield* taskRowOf(task))?.state, 'open')
          assert.deepStrictEqual(yield* steeringOf(attempt.run), [])
          const folded = yield* foldTask(yield* Database, task)
          assert.deepInclude(folded.runs[attempt.run], { state: 'queued' })
          assert.strictEqual(folded.state, 'open')
          const next = yield* claimed
          assert.deepInclude(next, { run: attempt.run, attempt: 2 })
          const prompt = promptOf(next)
          assert.include(prompt, '# Earlier attempts')
          assert.include(prompt, 'ended while it waited for answers')
        }),
      ),
  )

  it.effect(
    'gives the next attempt every question with its answer in its prompt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking(
            'Which port does the service listen on?',
            'May the check read the database?',
          )
          yield* pauseAttempt({
            ...attempt,
            activeMs: 0,
            reason: 'warm_period',
          })
          yield* answerQuestion({
            task,
            question: 1,
            text: 'Port 8080.',
            ...byAlice,
          })
          yield* skipQuestion({ task, question: 2, ...byAlice })
          const prompt = promptOf(yield* claimed)
          const part = prompt
            .split(/^(?=# )/mu)
            .find((text) => text.startsWith('# Questions and answers'))
          assert.isDefined(part)
          assert.include(part, 'Which port does the service listen on?')
          assert.include(part, 'Port 8080.')
          assert.include(part, 'alice')
          assert.include(part, 'May the check read the database?')
          assert.match(part ?? '', /[Ss]kipped/u)
        }),
      ),
  )

  it.effect('gives a prompt without that line after a lost attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        yield* createTask(newTask(project))
        yield* claimed
        yield* passing('2 minutes')
        const prompt = promptOf(yield* claimed)
        assert.include(prompt, '# Earlier attempts')
        assert.notInclude(prompt, 'ended while it waited for answers')
      }),
    ),
  )
})

describe('an answer that crosses the report of a pause', () => {
  it.effect(
    'queues the run at once when the answer comes first: the attempt still waits while the answers are not confirmed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          assert.deepInclude(yield* runRowOf(attempt.run), { state: 'running' })
          // The runner was handed the answers and did not carry them out.
          yield* heartbeat({ attempts: [{ ...attempt, activeMs: 0 }] })
          const from = yield* countOf(task)
          yield* pauseAttempt({
            ...attempt,
            activeMs: 500,
            reason: 'warm_period',
          })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            paused('warm_period', 500),
          ])
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'queued',
            holder: null,
          })
          // The message is not handed again to the next attempt.
          assert.deepStrictEqual(yield* steeringOf(attempt.run), [
            { number: 1, kind: 'answers', delivered: true },
          ])
          assert.strictEqual((yield* taskRowOf(task))?.state, 'open')
          assert.deepInclude(yield* claimed, { run: attempt.run, attempt: 2 })
        }),
      ),
  )

  it.effect('queues the run at the answer when the report comes first', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* asking('Which port?')
        yield* pauseAttempt({
          ...attempt,
          activeMs: 500,
          reason: 'warm_period',
        })
        yield* answerQuestion({ task, question: 1, text: '8080.', ...byAlice })
        assert.deepInclude(yield* runRowOf(attempt.run), { state: 'queued' })
        assert.deepStrictEqual(yield* steeringOf(attempt.run), [])
        assert.deepInclude(yield* claimed, { run: attempt.run, attempt: 2 })
      }),
    ),
  )

  it.effect(
    'is no pause when the run kept a valid result after the answers',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          yield* call(attempt, 'submit_result', {
            result: { plan: 'Listen on 8080.' },
          })
          assert.deepInclude(
            yield* Effect.flip(
              pauseAttempt({ ...attempt, activeMs: 0, reason: 'warm_period' }),
            ),
            { _tag: 'PauseRefusedError', why: 'not_waiting' },
          )
        }),
      ),
  )
})

describe('a run that kept a valid result while it waited', () => {
  // A run that asked and then handed in a valid result: the result skips its
  // question, and the run is running again.
  const handedIn = Effect.gen(function* () {
    const { task, attempt } = yield* asking('Which port?')
    assert.deepInclude(
      yield* call(attempt, 'submit_result', {
        result: { plan: 'Listen on 8080.' },
      }),
      { ok: true },
    )
    return { task, attempt }
  })

  // A run that kept a valid result while it still waited, with its question
  // open, as rows written before a result skipped the open questions hold
  // it. Written by hand, so the fold leaves the task out.
  const keptWhileWaiting = Effect.gen(function* () {
    const { task, attempt } = yield* asking('Which port?')
    const owner = (yield* TestOwner).owner
    yield* owner.query('update runs set result = $2 where id = $1', [
      attempt.run,
      JSON.stringify({ plan: 'Listen on 8080.' }),
    ])
    yield* byHand(owner, task, 'a run keeps a result while it waits')
    return { task, attempt }
  })

  for (const [named, made] of [
    ['handed in its result', handedIn],
    ['kept its result while it waited', keptWhileWaiting],
  ] as const) {
    it.effect(`is not paused by a report of the runner when it ${named}`, () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { attempt } = yield* made
          assert.deepInclude(
            yield* Effect.flip(
              pauseAttempt({ ...attempt, activeMs: 0, reason: 'warm_period' }),
            ),
            { _tag: 'PauseRefusedError', why: 'not_waiting' },
          )
        }).pipe(Effect.provideService(TestOwner, database)),
      ),
    )
  }

  for (const [named, lose] of [
    ['its lease runs out', passing('2 minutes')],
    ['its runner is gone', runnerGone('runner-1')],
  ] as const) {
    it.effect(
      `succeeds with the result it kept while it waited when ${named}, skips its open question, and the task goes on`,
      () =>
        withStore((database) =>
          Effect.gen(function* () {
            const { task, attempt } = yield* keptWhileWaiting
            const from = yield* countOf(task)
            yield* lose
            const written = yield* writtenFrom(task, from)
            assert.deepInclude(written[0], { type: 'run.lease_expired' })
            assert.deepInclude(written[0]?.payload, { outcome: 'succeeded' })
            const history = yield* inspectUsage({ task })
            assert.lengthOf(history.attempts, 1)
            assert.strictEqual(history.attempts[0]?.outcome, 'succeeded')
            assert.deepInclude(
              written.find((event) => event.type === 'question.skipped'),
              { payload: { number: 1, reason: 'result' } },
            )
            assert.deepInclude(yield* runRowOf(attempt.run), {
              state: 'succeeded',
              lost_attempts: 0,
            })
            const [row] = yield* (yield* Database).query(
              'select state, stage from tasks where id = $1',
              [task],
            )
            assert.deepStrictEqual(row, { state: 'open', stage: 'implement' })
          }).pipe(Effect.provideService(TestOwner, database)),
        ),
    )
  }
})

describe('a move and a cancel', () => {
  for (const [named, end] of [
    ['a move', (task: string) => moveTask({ task, stage: 'plan', ...byAlice })],
    ['a cancel', (task: string) => cancelTask({ task, ...byAlice })],
  ] as const) {
    it.effect(`cancel a paused run, which is over at once, at ${named}`, () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          yield* pauseAttempt({
            ...attempt,
            activeMs: 700,
            reason: 'warm_period',
          })
          const from = yield* countOf(task)
          yield* end(task)
          const ended = (yield* writtenFrom(task, from)).find(
            (event) => event.type === 'run.ended',
          )
          assert.deepInclude(ended, {
            payload: {
              state: 'cancelled',
              reason: named === 'a move' ? 'moved' : 'cancelled',
              active_ms: 0,
            },
          })
          assert.deepInclude(yield* runRowOf(attempt.run), {
            state: 'cancelled',
            over: true,
            holder: null,
            active_ms: '700',
          })
          // The change names the open question of the paused run, which it
          // closed.
          const changed = (yield* writtenFrom(task, from)).find(
            (event) =>
              event.type ===
              (named === 'a move' ? 'task.moved' : 'task.cancelled'),
          )
          assert.deepInclude(changed?.payload, { questions: [1] })
          const [question] = yield* (yield* Database).query(
            'select state from questions where task = $1 and number = 1',
            [task],
          )
          assert.deepStrictEqual(question, { state: 'closed' })
          const folded = yield* foldTask(yield* Database, task)
          assert.deepInclude(folded.runs[attempt.run], {
            state: 'cancelled',
            over: true,
          })
          assert.deepInclude(folded.questions[1], { state: 'closed' })
        }),
      ),
    )
  }
})

describe('a result that comes after the report of a pause', () => {
  it.effect(
    'is refused as a call of an ended attempt, and the run stays paused',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* asking('Which port?')
          yield* pauseAttempt({
            ...attempt,
            activeMs: 0,
            reason: 'warm_period',
          })
          const from = yield* countOf(task)
          assert.deepInclude(
            yield* Effect.flip(
              call(attempt, 'submit_result', {
                result: { plan: 'Listen on 8080.' },
              }),
            ),
            { _tag: 'AttemptRefusedError', why: 'ended' },
          )
          assert.strictEqual(yield* countOf(task), from)
          assert.deepInclude(yield* runRowOf(attempt.run), { state: 'paused' })
        }),
      ),
  )
})
