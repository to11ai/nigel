import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { Admission } from '../../src/runs/admission.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { pauseAttempt } from '../../src/runs/pause.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import type { EventType } from '../../src/store/event-types.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import type { TransactionClock } from '../../src/store/transaction-clock.ts'
import type { TestDatabase } from '../helpers/database.ts'
import { applyProcess, chain, claimOf, newTask } from '../helpers/engine.ts'
import { call, claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const by = { writer: 'person', actor: alice } as const

const confirmRedirect = (run: string) =>
  heartbeat({
    attempts: [
      {
        run,
        attempt: 1,
        activeMs: 0,
        confirmed: [{ id: 1, way: 'next_turn' }],
      },
    ],
  })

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

const redirected = Effect.gen(function* () {
  const { task, attempt } = yield* running
  yield* submit(attempt, { plan: 'Add GET /health.' })
  yield* redirectTask({ task, run: attempt.run, text: 'Use port 8080.', ...by })
  return { task, attempt }
})

// The runner receives the first message of attempt 1 and confirms it.
const confirmed = (run: string) =>
  Effect.andThen(
    heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] }),
    confirmRedirect(run),
  )

describe('a redirect', () => {
  for (const paused of [true, false]) {
    it.effect(
      `queues the same run when a pause comes ${paused ? 'before the redirect' : 'before confirmation of the redirect'}`,
      () =>
        withStore(({ owner }) =>
          Effect.gen(function* () {
            const { task, attempt } = yield* running
            const { run } = attempt
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?' }],
            })
            const pause = pauseAttempt({
              ...attempt,
              activeMs: 0,
              reason: 'warm_period',
            })
            if (paused) yield* pause
            yield* redirectTask({
              task,
              run: attempt.run,
              text: 'Use HTTPS.',
              ...by,
            })
            if (!paused) {
              yield* heartbeat({ attempts: [{ ...attempt, activeMs: 0 }] })
              yield* pause
            }
            const folded = yield* foldTask(owner, task)
            assert.strictEqual(folded.state, 'open')
            assert.strictEqual(folded.runs[run]?.state, 'queued')
            assert.deepStrictEqual(folded.questions[1], {
              run,
              state: 'skipped',
              by: alice,
            })
            const rows = yield* rowsOf(owner, task)
            assert.deepStrictEqual(
              rows.map((row) => row.kind),
              paused ? [] : ['redirect'],
            )
            const next = yield* claimOf(task)
            assert.deepStrictEqual([next.run, next.attempt], [run, 2])
            assert.include(
              next.spec.kind === 'agent' ? next.spec.prompt : '',
              'Redirect from alice:\n\nUse HTTPS.',
            )
          }),
        ),
    )
  }

  it.effect(
    'get_task retells a removed answer carried by a redirect but no skip that it left out',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* call(attempt, 'ask', {
            questions: [{ text: 'Which port?' }, { text: 'Which host?' }],
          })
          yield* answerQuestion({ task, question: 1, text: '8080.', ...by })
          const answer = (yield* threadOf(task)).find(
            (e) => e.type === 'question.answered',
          )
          yield* removePayload(task, String(answer?.cursor), 'A secret.', alice)
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use HTTPS.',
            ...by,
          })
          const read = Effect.gen(function* () {
            const reply = yield* call(attempt, 'get_task', {})
            if (!('task' in reply)) return assert.fail('expected the task')
            return reply.task.thread
          })
          const before = yield* read
          assert.isEmpty(before.notes)
          assert.lengthOf(
            before.questions.filter(
              ({ text }) => text === '(Not answered yet.)',
            ),
            2,
          )
          yield* heartbeat({ attempts: [{ ...attempt, activeMs: 0 }] })
          assert.deepStrictEqual(yield* read, {
            notes: [
              { text: 'Redirect from alice:', trust: 'person' },
              { text: 'Use HTTPS.', trust: 'person' },
            ],
            questions: [
              { text: 'Question 1:', trust: 'person' },
              { text: 'Which port?', trust: 'agent' },
              { text: 'Answer from alice:', trust: 'external' },
              { text: '(This answer was removed.)', trust: 'person' },
              { text: 'Question 2:', trust: 'person' },
              { text: 'Which host?', trust: 'agent' },
              { text: '(Not answered yet.)', trust: 'person' },
            ],
            followUps: [],
            memories: [],
            files: [],
          })
        }),
      ),
  )

  it.effect(
    'ends a wait with the answers and instruction in one redirect',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          yield* call(attempt, 'ask', {
            questions: [
              { text: 'Which port?' },
              { text: 'Which host?', to: ['bob'] },
              { text: 'Which user?' },
            ],
          })
          yield* answerQuestion({ task, question: 1, text: '8080.', ...by })
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use HTTPS.',
            ...by,
          })
          const events = yield* threadOf(task)
          assert.deepStrictEqual(
            events
              .filter((e) => e.type === 'question.skipped')
              .map(({ actor, payload }) => ({ actor, payload })),
            [
              {
                actor: alice,
                payload: { number: 2, reason: 'redirect', as_owner: true },
              },
              { actor: alice, payload: { number: 3, reason: 'redirect' } },
            ],
          )
          const folded = yield* foldTask(owner, task)
          assert.strictEqual(folded.state, 'open')
          assert.strictEqual(folded.runs[run]?.state, 'running')
          assert.deepStrictEqual(folded.questions, {
            1: { run, state: 'answered', by: alice },
            2: { run, state: 'skipped', by: alice, to: ['bob'] },
            3: { run, state: 'skipped', by: alice },
          })
          const rows = yield* rowsOf(owner, task)
          assert.strictEqual(rows.length, 1)
          assert.strictEqual(rows[0]?.kind, 'redirect')
          assert.match(
            String(rows[0]?.text),
            /Which port\?[\s\S]*Answer from alice:\n\n8080\.\n\nRedirect from alice:\n\nUse HTTPS\.$/u,
          )
          assert.deepStrictEqual(
            rows[0]?.events,
            ['question.asked', 'question.answered', 'redirect.requested'].map(
              (type) => String(events.find((e) => e.type === type)?.cursor),
            ),
          )
          yield* confirmed(run)
          assert.deepInclude(
            yield* Effect.flip(
              pauseAttempt({ ...attempt, activeMs: 0, reason: 'warm_period' }),
            ),
            { _tag: 'PauseRefusedError', why: 'not_waiting' },
          )
        }),
      ),
  )

  it.effect(
    'appends redirect.requested and reaches a running agent as a message that is written whole',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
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
            run: attempt.run,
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
          const { task, attempt } = yield* running
          const before = yield* countOf(owner, task)
          const limit = defaults.redirect.textBytes
          // Why a character of two bytes: the limit counts bytes.
          const long = 'é'.repeat(limit / 2 + 1)
          for (const text of ['', ' \n\t', long]) {
            assert.deepInclude(
              yield* Effect.flip(
                redirectTask({ task, run: attempt.run, text, ...by }),
              ),
              { _tag: 'TaskRefusedError', input: 'text' },
              JSON.stringify(text.slice(0, 10)),
            )
          }
          assert.deepStrictEqual(yield* countOf(owner, task), before)
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'é'.repeat(limit / 2),
            ...by,
          })
        }),
      ),
  )

  it.effect(
    'writes nothing and returns no_live_run for queued, action and cancelled runs',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          // An action runs.
          const { id: action } = yield* createTask(
            newTask(project, { start: 'triage' }),
          )
          yield* claimOf(action)
          // The run of the plan is queued and not claimed.
          const { id: queued } = yield* createTask(newTask(project))
          const { id: cancelled } = yield* createTask(newTask(project))
          yield* cancelTask({ task: cancelled, ...by })
          for (const task of [queued, action, cancelled]) {
            const before = yield* countOf(owner, task)
            assert.deepInclude(
              yield* Effect.flip(
                redirectTask({
                  task,
                  run: 'old',
                  text: 'Use port 8080.',
                  ...by,
                }),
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
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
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
          yield* confirmRedirect(run)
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
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'The key is 1234.',
            ...by,
          })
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
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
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
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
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
          yield* confirmed(run)
          assert.deepInclude(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?' }],
            }),
            { ok: true },
          )
        }),
      ),
  )
})

const lastOf = (task: string, type: EventType) =>
  Effect.map(threadOf(task), (thread) =>
    thread.findLast((event) => event.type === type),
  )

const foldedRun = (task: string, run: string) =>
  Effect.map(
    Effect.flatMap(Database, (db) => foldTask(db, task)),
    (folded) => folded.runs[run],
  )

describe('a redirect of a run that kept a result', () => {
  it.effect(
    'drops the result in its own change, and a valid result after the confirmation ends the run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const { run } = attempt
          const first = { plan: 'Add GET /health.' }
          yield* submit(attempt, first)
          assert.deepStrictEqual((yield* foldedRun(task, run))?.result, first)
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
          assert.deepInclude((yield* threadOf(task)).at(-1), {
            type: 'redirect.requested',
            payload: { text: 'Use port 8080.', result_dropped: true },
          })
          assert.deepInclude(yield* foldedRun(task, run), {
            state: 'running',
            result: null,
          })
          yield* confirmed(run)
          assert.deepInclude(
            yield* submit(attempt, { plan: 'Serve GET /health on 8080.' }),
            { ok: true },
          )
          assert.deepStrictEqual(
            yield* report(attempt, { state: 'succeeded' }),
            { queued: false },
          )
          assert.deepInclude((yield* lastOf(task, 'run.ended'))?.payload, {
            state: 'succeeded',
            result: { plan: 'Serve GET /health on 8080.' },
          })
        }),
      ),
  )

  it.effect(
    'still counts the dropped result towards the limit without telling the agent it was kept',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* running
          const limit = defaults.run.validResults
          for (let i = 1; i <= limit; i += 1) {
            yield* submit(attempt, { plan: `Plan ${i}.` })
          }
          yield* redirectTask({
            task,
            run: attempt.run,
            text: 'Use port 8080.',
            ...by,
          })
          yield* confirmed(attempt.run)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'Use 8080.' }),
            {
              ok: false,
              fault: 'limit',
              message: `A run hands in at most ${limit} valid results. End your turn.`,
            },
          )
        }),
      ),
  )

  it.effect(
    'leaves the run without a result once the runner confirmed it, so an end without a new one fails the run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* redirected
          yield* confirmed(attempt.run)
          assert.deepStrictEqual(
            yield* report(attempt, { state: 'succeeded' }),
            { queued: false },
          )
          assert.deepInclude((yield* lastOf(task, 'run.ended'))?.payload, {
            state: 'failed',
            reason: 'no_result',
          })
        }),
      ),
  )
})

describe('a reported end that crosses a redirect', () => {
  it.effect(
    'is taken as a give-back, and the next attempt reads the redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* redirected
          const { run } = attempt
          // The runner had not learned of the redirect when the turn ended.
          assert.deepStrictEqual(
            yield* report(attempt, { state: 'succeeded' }, 1500),
            { queued: true },
          )
          const thread = yield* threadOf(task)
          assert.notInclude(
            thread.map(({ type }) => type),
            'run.ended',
          )
          const last = thread.at(-1)
          assert.strictEqual(last?.type, 'run.released')
          assert.deepInclude(last?.payload, {
            runner: 'runner-1',
            give_backs: 1,
            active_ms: 1500,
          })
          assert.notProperty(last?.payload, 'result_dropped')
          const folded = yield* foldTask(yield* Database, task)
          assert.deepInclude(folded.runs[run], {
            state: 'queued',
            holder: null,
            result: null,
            giveBacks: 1,
            lostAttempts: 0,
            activeMs: 1500,
          })
          assert.strictEqual(folded.activeMs, 1500)
          const second = yield* claimOf(task)
          assert.deepStrictEqual([second.run, second.attempt], [run, 2])
          assert.include(
            second.spec.kind === 'agent' ? second.spec.prompt : '',
            '# Decisions and notes\n\nRedirect from alice:\n\nUse port 8080.',
          )
          // No redirect is open now: an end without a result fails the run.
          assert.deepStrictEqual(
            yield* report(second, { state: 'succeeded' }),
            { queued: false },
          )
          assert.deepInclude((yield* lastOf(task, 'run.ended'))?.payload, {
            state: 'failed',
            reason: 'no_result',
          })
        }),
      ),
  )

  it.effect('counts towards the limit of the give-backs', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* running
        let current: { readonly run: string; readonly attempt: number } =
          attempt
        for (let i = 1; i <= defaults.lease.giveBacks; i += 1) {
          yield* redirectTask({
            task,
            run: attempt.run,
            text: `Try ${i}.`,
            ...by,
          })
          assert.deepStrictEqual(
            yield* report(current, { state: 'succeeded' }),
            { queued: true },
          )
          current = yield* claimOf(task)
        }
        yield* redirectTask({ task, run: attempt.run, text: 'Stop.', ...by })
        assert.deepStrictEqual(yield* report(current, { state: 'succeeded' }), {
          queued: false,
        })
        assert.deepInclude((yield* lastOf(task, 'run.released'))?.payload, {
          give_backs: defaults.lease.giveBacks + 1,
        })
        assert.deepInclude((yield* lastOf(task, 'run.ended'))?.payload, {
          state: 'failed',
          reason: 'release_limit',
        })
      }),
    ),
  )
})

describe('a lost lease of a redirected run', () => {
  it.effect(
    'counts a lost attempt and queues the run again, and the next attempt reads the redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* redirected
          assert.isNull((yield* foldedRun(task, attempt.run))?.result)
          yield* passing(defaults.lease.leaseMs + defaults.lease.checkMs)
          assert.deepInclude(
            (yield* lastOf(task, 'run.lease_expired'))?.payload,
            { outcome: 'queued' },
          )
          assert.deepInclude(yield* foldedRun(task, attempt.run), {
            state: 'queued',
            lostAttempts: 1,
            result: null,
          })
          const second = yield* claimOf(task)
          assert.deepStrictEqual([second.run, second.attempt], [attempt.run, 2])
          assert.include(
            second.spec.kind === 'agent' ? second.spec.prompt : '',
            'Redirect from alice:\n\nUse port 8080.',
          )
        }),
      ),
  )
})

describe('a run queued again after a redirect', () => {
  // Hands in a result in attempt 1, redirects, lets `end` queue the run
  // again and claims attempt 2. The event that queued it says nothing of a
  // result, the run may ask, and an end without a new result fails it.
  const queuedAgain = (
    end: (attempt: {
      readonly run: string
      readonly attempt: number
    }) => Effect.Effect<
      unknown,
      unknown,
      Database | TransactionClock | Admission | TestDatabase
    >,
    type: 'run.released' | 'run.retried',
  ) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* redirected
        yield* end(attempt)
        assert.notProperty(
          (yield* lastOf(task, type))?.payload,
          'result_dropped',
        )
        const second = yield* claimOf(task)
        assert.deepStrictEqual([second.run, second.attempt], [attempt.run, 2])
        assert.deepInclude(
          yield* call(second, 'ask', { questions: [{ text: 'Which port?' }] }),
          { ok: true },
        )
        yield* report(second, { state: 'succeeded' })
        assert.deepInclude((yield* lastOf(task, 'run.ended'))?.payload, {
          state: 'failed',
          reason: 'no_result',
        })
      }),
    )

  it.effect('keeps no result after a give-back', () =>
    queuedAgain(
      ({ run, attempt }) => giveBack({ run, attempt, activeMs: 0 }),
      'run.released',
    ),
  )

  it.effect('keeps no result after a run that could not run', () =>
    queuedAgain(
      Effect.fnUntraced(function* (attempt) {
        const reply = yield* report(attempt, {
          state: 'failed',
          reason: 'could_not_run',
        })
        assert.deepStrictEqual(reply, { queued: true })
        yield* passing(defaults.couldNotRun.firstPauseMs)
      }),
      'run.retried',
    ),
  )
})
