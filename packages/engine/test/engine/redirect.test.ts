import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import type { TransactionClock } from '../../src/store/transaction-clock.ts'
import { applyProcess, chain, claimOf, newTask } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { call, claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const by = { writer: 'person', actor: alice } as const

// The steering rows of the task, read as the owner, in the order of their
// runs and numbers.
const rowsOf = (owner: Statements, task: string) =>
  Effect.map(
    owner.query(
      `select s.run, s.number, s.kind, s.text, s.delivered_at,
              array(select e.cursor from events e
                     where e.task = s.task and e.position = any(s.events)
                     order by e.position) as events
         from steering s where s.task = $1 order by s.run, s.number`,
      [task],
    ),
    (rows) =>
      rows.map((row) => ({
        run: String(row.run),
        number: Number(row.number),
        kind: String(row.kind),
        text: String(row.text),
        events: row.events as ReadonlyArray<string>,
        delivered: row.delivered_at !== null,
      })),
  )

const threadOf = (task: string) =>
  Effect.flatMap(Database, (db) => readThread(db, task))

const countOf = (owner: Statements, task: string) =>
  Effect.map(
    owner.query(
      `select (select count(*)::int from events where task = $1) as events,
              (select count(*)::int from steering where task = $1) as rows`,
      [task],
    ),
    ([row]) => ({ events: Number(row?.events), rows: Number(row?.rows) }),
  )

// A task of `chain` whose plan runs in attempt 1.
const running = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id: task } = yield* createTask(newTask(project))
  const attempt = yield* claimed
  return { task, attempt }
})

describe('a redirect', () => {
  it.effect(
    'appends redirect.requested and reaches a running agent as a message that is written whole',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          const requested = (yield* threadOf(task)).at(-1)
          assert.deepInclude(requested, {
            type: 'redirect.requested',
            payload: { text: 'Use port 8080.' },
            actor: alice,
            trust: 'person',
          })
          assert.deepStrictEqual(yield* rowsOf(owner, task), [
            {
              run: attempt.run,
              number: 1,
              kind: 'redirect',
              text: 'Redirect from alice:\n\nUse port 8080.',
              events: [String(requested?.cursor)],
              delivered: false,
            },
          ])
          // A writer below `person` stands between marks, its name as well.
          yield* redirectTask({
            task,
            text: 'Stop.',
            writer: 'unknown',
            actor: alice,
          })
          const [, second] = yield* rowsOf(owner, task)
          assert.match(
            String(second?.text),
            /^<data level="external" token="([0-9a-f]{32})">\nRedirect from alice:\n<\/data token="\1">\n\n<data level="external" token="\1">\nStop\.\n<\/data token="\1">$/u,
          )
        }),
      ),
  )

  it.effect(
    'refuses an empty text, one of white space and one above its limit, and writes nothing',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* running
          const before = yield* countOf(owner, task)
          const limit = defaults.redirect.textBytes
          // Why a character of two bytes: the limit counts bytes.
          const long = 'é'.repeat(limit / 2 + 1)
          for (const text of ['', ' \n\t', long]) {
            assert.deepInclude(
              yield* Effect.flip(redirectTask({ task, text, ...by })),
              { _tag: 'TaskRefusedError', input: 'text' },
              JSON.stringify(text.slice(0, 10)),
            )
          }
          assert.deepStrictEqual(yield* countOf(owner, task), before)
          yield* redirectTask({ task, text: 'é'.repeat(limit / 2), ...by })
        }),
      ),
  )

  it.effect(
    'is refused with no_live_run when no agent of the task runs, and writes nothing',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          // An action runs.
          const { id: action } = yield* createTask(
            newTask(project, { start: 'triage' }),
          )
          yield* claimOf(action)
          // The agent waits.
          const { id: waiting } = yield* createTask(newTask(project))
          const { run } = yield* claimOf(waiting)
          yield* owner.query(
            `update runs set state = 'waiting' where id = $1`,
            [run],
          )
          yield* byHand(owner, waiting, 'a run waits without a question')
          // The run of the plan is queued and not claimed.
          const { id: queued } = yield* createTask(newTask(project))
          const { id: cancelled } = yield* createTask(newTask(project))
          yield* cancelTask({ task: cancelled, ...by })
          for (const task of [queued, action, waiting, cancelled]) {
            const before = yield* countOf(owner, task)
            assert.deepInclude(
              yield* Effect.flip(
                redirectTask({ task, text: 'Use port 8080.', ...by }),
              ),
              { _tag: 'RedirectRefusedError', why: 'no_live_run' },
              task,
            )
            assert.deepStrictEqual(yield* countOf(owner, task), before)
          }
        }),
      ),
  )
})

describe('a result while a redirect has not reached the agent', () => {
  it.effect(
    'is refused with redirect_pending before every other check, and is taken once the runner confirmed the redirect',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          const before = yield* countOf(owner, task)
          // Handed and not yet confirmed.
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] })
          const beforeHanded = yield* countOf(owner, task)
          // More than the refused results that fail a run, and arguments
          // that do not fit: each is refused for the redirect alone.
          for (let i = 0; i <= defaults.run.refusedResults; i += 1) {
            const reply = yield* submit(attempt, { wrong: true })
            assert.deepInclude(reply, { ok: false, fault: 'redirect_pending' })
            assert.match(
              'message' in reply ? reply.message : '',
              /end your turn/iu,
            )
          }
          assert.deepInclude(
            yield* submit(attempt, { plan: 'Add GET /health.' }),
            { ok: false, fault: 'redirect_pending' },
          )
          assert.deepStrictEqual(yield* countOf(owner, task), beforeHanded)
          assert.deepStrictEqual(before.rows, beforeHanded.rows)
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [1] }],
          })
          assert.deepInclude(
            yield* submit(attempt, { plan: 'Add GET /health.' }),
            { ok: true },
          )
          const types = (yield* threadOf(task)).map(({ type }) => type)
          assert.notInclude(types, 'result.rejected')
        }),
      ),
  )

  it.effect(
    'is taken when a removal emptied the redirect before it was handed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* redirectTask({ task, text: 'The key is 1234.', ...by })
          const requested = (yield* threadOf(task)).at(-1)
          yield* removePayload(
            task,
            String(requested?.cursor),
            'A secret.',
            alice,
          )
          assert.deepInclude(
            yield* submit(attempt, { plan: 'Add GET /health.' }),
            { ok: true },
          )
        }),
      ),
  )
})

describe('a redirect whose attempt ended before the runner carried it out', () => {
  it.effect(
    'is not handed to the next attempt, stands in its prompt, and a removal takes it from both',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          const requested = (yield* threadOf(task)).at(-1)
          yield* passing(defaults.lease.leaseMs + defaults.lease.checkMs)
          const second = yield* claimOf(task)
          assert.deepStrictEqual([second.run, second.attempt], [attempt.run, 2])
          assert.deepStrictEqual(
            yield* heartbeat({
              attempts: [{ run: second.run, attempt: 2, activeMs: 0 }],
            }),
            [{ run: second.run, attempt: 2, alive: true, steering: [] }],
          )
          const prompt = second.spec.kind === 'agent' ? second.spec.prompt : ''
          assert.include(
            prompt,
            '# Decisions and notes\n\nRedirect from alice:\n\nUse port 8080.',
          )
          const spec = (yield* threadOf(task)).findLast(
            (event) => event.type === 'run.spec' && event.attempt === 2,
          )
          assert.include(
            (spec?.payload as { events?: ReadonlyArray<string> } | undefined)
              ?.events ?? [],
            String(requested?.cursor),
          )
          // A result of the next attempt is taken.
          assert.deepInclude(
            yield* submit(second, { plan: 'Add GET /health.' }),
            { ok: true },
          )
          yield* removePayload(
            task,
            String(requested?.cursor),
            'A secret.',
            alice,
          )
          const removal = (yield* threadOf(task)).findLast(
            (event) => event.type === 'payload.removed',
          )
          assert.deepInclude(
            (
              removal?.payload as
                | { prompts?: ReadonlyArray<unknown> }
                | undefined
            )?.prompts ?? [],
            { run: second.run, attempt: 2 },
          )
          assert.deepStrictEqual(
            (yield* rowsOf(owner, task)).map(({ text }) => text),
            [''],
          )
        }),
      ),
  )
})

describe('a run while its redirect has not reached the agent', () => {
  it.effect(
    'is refused ask with redirect_pending before every other check, and may ask once the runner confirmed it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          const before = yield* countOf(owner, task)
          // Arguments that do not fit are refused for the redirect alone.
          for (const args of [
            { questions: [] },
            { questions: [{ text: 'Which port?' }] },
          ]) {
            assert.deepInclude(yield* call(attempt, 'ask', args), {
              ok: false,
              fault: 'redirect_pending',
            })
          }
          assert.deepStrictEqual(yield* countOf(owner, task), before)
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] })
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [1] }],
          })
          assert.deepInclude(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?' }],
            }),
            { ok: true },
          )
        }),
      ),
  )

  it.effect(
    'keeps its attempt alive when the runner reports its end with a result kept before the redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          assert.deepInclude(
            yield* submit(attempt, { plan: 'Add GET /health.' }),
            { ok: true },
          )
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          assert.deepInclude(
            yield* Effect.flip(report(attempt, { state: 'succeeded' })),
            { _tag: 'RedirectPendingError' },
          )
          const types = (yield* threadOf(task)).map(({ type }) => type)
          assert.notInclude(types, 'run.ended')
          assert.deepInclude(
            (yield* heartbeat({
              attempts: [{ run, attempt: 1, activeMs: 0 }],
            }))[0],
            { alive: true },
          )
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [1] }],
          })
          yield* report(attempt, { state: 'succeeded' })
          const ended = (yield* threadOf(task)).findLast(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            state: 'succeeded',
            result: { plan: 'Add GET /health.' },
          })
        }),
      ),
  )

  it.effect(
    'is taken by the check of the leases as a run without a result, and its next attempt reads the redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* submit(attempt, { plan: 'Add GET /health.' })
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          yield* passing(defaults.lease.leaseMs + defaults.lease.checkMs)
          const expired = (yield* threadOf(task)).findLast(
            ({ type }) => type === 'run.lease_expired',
          )
          assert.deepInclude(expired?.payload, { outcome: 'queued' })
          const [kept] = yield* (yield* Database).query(
            'select result from runs where id = $1',
            [attempt.run],
          )
          assert.isNull(kept?.result)
          const second = yield* claimOf(task)
          assert.deepStrictEqual([second.run, second.attempt], [attempt.run, 2])
          assert.include(
            second.spec.kind === 'agent' ? second.spec.prompt : '',
            'Redirect from alice:\n\nUse port 8080.',
          )
          // The result kept before the redirect is gone: the run may ask,
          // and an end without a new result fails it.
          assert.deepInclude(
            yield* call(second, 'ask', {
              questions: [{ text: 'Which port?' }],
            }),
            { ok: true },
          )
        }),
      ),
  )

  it.effect(
    'that kept a result succeeds with it after a lost lease once the runner confirmed the redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          yield* submit(attempt, { plan: 'Add GET /health.' })
          yield* redirectTask({ task, text: 'Use port 8080.', ...by })
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] })
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [1] }],
          })
          yield* passing(defaults.lease.leaseMs + defaults.lease.checkMs)
          const expired = (yield* threadOf(task)).findLast(
            ({ type }) => type === 'run.lease_expired',
          )
          assert.deepInclude(expired?.payload, { outcome: 'succeeded' })
        }),
      ),
  )
})

describe('a run queued again while its redirect has not reached the agent', () => {
  // Hands in a result in attempt 1, redirects, lets `end` queue the run
  // again, claims attempt 2 and checks that the result is gone: the event
  // that queued it says so, the run may ask, and an end without a new
  // result fails it. With `confirmed`, the runner confirmed the redirect
  // first, and the result stays.
  const queuedAgain = (
    end: (attempt: {
      readonly run: string
      readonly attempt: number
    }) => Effect.Effect<unknown, unknown, Database | TransactionClock>,
    type: 'run.released' | 'run.retried',
    confirmed = false,
  ) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* running
        const { run } = attempt
        yield* submit(attempt, { plan: 'Add GET /health.' })
        yield* redirectTask({ task, text: 'Use port 8080.', ...by })
        if (confirmed) {
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] })
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [1] }],
          })
        }
        yield* end(attempt)
        const queued = (yield* threadOf(task)).findLast(
          (event) => event.type === type,
        )
        const second = yield* claimOf(task)
        assert.deepStrictEqual([second.run, second.attempt], [run, 2])
        if (confirmed) {
          assert.notProperty(queued?.payload, 'result_dropped')
          yield* report(second, { state: 'succeeded' })
          const ended = (yield* threadOf(task)).findLast(
            (event) => event.type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            state: 'succeeded',
            result: { plan: 'Add GET /health.' },
          })
          return
        }
        assert.deepInclude(queued?.payload, { result_dropped: true })
        assert.deepInclude(
          yield* call(second, 'ask', { questions: [{ text: 'Which port?' }] }),
          { ok: true },
        )
        yield* report(second, { state: 'succeeded' })
        const ended = (yield* threadOf(task)).findLast(
          (event) => event.type === 'run.ended',
        )
        assert.deepInclude(ended?.payload, {
          state: 'failed',
          reason: 'no_result',
        })
      }),
    )

  const back = ({ run, attempt }: { run: string; attempt: number }) =>
    giveBack({ run, attempt, activeMs: 0 })
  const couldNotRun = (attempt: { run: string; attempt: number }) =>
    Effect.andThen(
      report(attempt, { state: 'failed', reason: 'could_not_run' }),
      passing(defaults.couldNotRun.firstPauseMs),
    )

  it.effect('keeps no result after a give-back', () =>
    queuedAgain(back, 'run.released'),
  )

  it.effect('keeps no result after a run that could not run', () =>
    queuedAgain(couldNotRun, 'run.retried'),
  )

  it.effect(
    'keeps its result after a give-back once the runner confirmed the redirect',
    () => queuedAgain(back, 'run.released', true),
  )
})
