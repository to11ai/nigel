import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { AskablePeople } from '../../src/engine/people.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { call, claimed, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const planner = { kind: 'agent', id: 'planner' } as const

// A task of the chain whose run of `plan` the runner has claimed.
const claimedPlan = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  return { task: id, attempt: yield* claimed }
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

// The state of the task and of a run, as their rows hold them.
const statesOf = (task: string, run: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [taskRow] = yield* database.query(
      'select state from tasks where id = $1',
      [task],
    )
    const [runRow] = yield* database.query(
      'select state from runs where id = $1',
      [run],
    )
    return { task: taskRow?.state, run: runRow?.state }
  })

describe('ask', () => {
  it.effect(
    'appends one question.asked for each question in the order of the call, numbered from 1, and the run and the task wait',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const from = yield* countOf(task)
          const reply = yield* call(attempt, 'ask', {
            questions: [
              { text: 'Which port does the service listen on?' },
              { text: 'May the check read the database?' },
            ],
          })
          assert.deepStrictEqual(reply, {
            ok: true,
            questions: [1, 2],
            message:
              'Asked as questions 1 and 2. End your turn now. The answers come in your next turn.',
          })
          const asked = (number: number, text: string) => ({
            type: 'question.asked',
            payload: { number, text },
            actor: planner,
            trust: 'agent' as const,
            run: attempt.run,
            attempt: 1,
          })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            asked(1, 'Which port does the service listen on?'),
            asked(2, 'May the check read the database?'),
          ])
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'waiting',
            run: 'waiting',
          })
          assert.deepStrictEqual(
            yield* (yield* Database).query(
              `select task, number, run, text, state from questions
                where task = $1 order by number`,
              [task],
            ),
            [
              {
                task,
                number: 1,
                run: attempt.run,
                text: 'Which port does the service listen on?',
                state: 'open',
              },
              {
                task,
                number: 2,
                run: attempt.run,
                text: 'May the check read the database?',
                state: 'open',
              },
            ],
          )
          const folded = yield* foldTask(yield* Database, task)
          assert.deepStrictEqual(folded.questions, {
            1: { run: attempt.run, state: 'open' },
            2: { run: attempt.run, state: 'open' },
          })
          assert.strictEqual(folded.state, 'waiting')
          assert.strictEqual(folded.runs[attempt.run]?.state, 'waiting')
        }),
      ),
  )

  it.effect(
    'refuses a call without a question, with an empty text or with a text above 64 KB whole, names the fault and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const before = yield* countOf(task)
          const fits = { text: 'Which port?' }
          const shape = {
            ok: false as const,
            fault: 'arguments' as const,
            message:
              'ask takes questions, a list of one or more questions, each with text and optionally to, a list of names without repeats',
          }
          for (const args of [
            undefined,
            {},
            { questions: [] },
            { questions: 'Which port?' },
            { questions: [fits], more: 1 },
            { questions: [fits, 'Which host?'] },
            { questions: [fits, { text: 7 }] },
            { questions: [fits, { text: 'x', more: 1 }] },
            { questions: [{ text: 'a\u0000b' }, 'Which host?'] },
          ]) {
            assert.deepStrictEqual(
              yield* call(attempt, 'ask', args, 'ask-1'),
              shape,
            )
          }
          assert.deepStrictEqual(
            yield* call(
              attempt,
              'ask',
              { questions: [fits, { text: '' }] },
              'ask-1',
            ),
            {
              ok: false,
              fault: 'arguments',
              message: 'The text of questions[1] is empty. Ask in words.',
            },
          )
          // Fewer than 64 K characters, and more than 64 KB.
          const tooLong = `${'é'.repeat(32 * 1024)}a`
          assert.deepStrictEqual(
            yield* call(
              attempt,
              'ask',
              { questions: [fits, { text: tooLong }] },
              'ask-1',
            ),
            {
              ok: false,
              fault: 'limit',
              message:
                'A question holds at most 64 KB of text, and questions[1] holds more. Shorten it.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'open',
            run: 'running',
          })
          // Nothing was kept under the id, so the call is carried out. 64 KB
          // exactly, in characters of two bytes each, fits.
          const longest = 'é'.repeat(32 * 1024)
          assert.deepInclude(
            yield* call(
              attempt,
              'ask',
              { questions: [fits, { text: longest }] },
              'ask-1',
            ),
            { ok: true, questions: [1, 2] },
          )
        }),
      ),
  )

  it.effect(
    'refuses a call of a run that keeps a valid result with result_kept, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* submit(attempt, { plan: 'Add GET /health.' })
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?' }],
            }),
            {
              ok: false,
              fault: 'result_kept',
              message:
                'The run keeps a valid result, and a result wins over a question. End your turn, or hand in another result.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'open',
            run: 'running',
          })
        }),
      ),
  )

  it.effect(
    'lets a heartbeat and a tool call of a waiting attempt pass the fence, and a second call adds its questions to the open ones',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* call(attempt, 'ask', { questions: [{ text: 'Which port?' }] })
          const [beat] = yield* heartbeat({
            attempts: [{ ...attempt, activeMs: 1000 }],
          })
          assert.deepInclude(beat, { alive: true })
          assert.deepInclude(
            yield* call(attempt, 'post_update', { text: 'Waiting.' }),
            { ok: true },
          )
          assert.deepStrictEqual(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which host?' }, { text: 'Which user?' }],
            }),
            {
              ok: true,
              questions: [2, 3],
              message:
                'Asked as questions 2 and 3. End your turn now. The answers come in your next turn.',
            },
          )
          assert.deepStrictEqual(
            (yield* foldTask(yield* Database, task)).questions,
            {
              1: { run: attempt.run, state: 'open' },
              2: { run: attempt.run, state: 'open' },
              3: { run: attempt.run, state: 'open' },
            },
          )
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'waiting',
            run: 'waiting',
          })
        }),
      ),
  )

  it.effect('carries out a call that is repeated with its id once', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedPlan
        const args = { questions: [{ text: 'Which port?' }] }
        const reply = yield* call(attempt, 'ask', args, 'ask-1')
        const before = yield* countOf(task)
        assert.deepStrictEqual(
          yield* call(attempt, 'ask', args, 'ask-1'),
          reply,
        )
        assert.strictEqual(yield* countOf(task), before)
        assert.deepStrictEqual(
          Object.keys((yield* foldTask(yield* Database, task)).questions),
          ['1'],
        )
      }),
    ),
  )

  it.effect(
    'takes 30 open questions of a run, refuses more whole with the limit and how many are open, and numbers the questions of a later run on',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const questions = (count: number) => ({
            questions: Array.from({ length: count }, (_, n) => ({
              text: `Question ${n + 1}?`,
            })),
          })
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* call(attempt, 'ask', questions(31)), {
            ok: false,
            fault: 'limit',
            message:
              'A run has at most 30 open questions. It has 0 open, and this call asks 31.',
          })
          assert.strictEqual(yield* countOf(task), before)
          const taken = yield* call(attempt, 'ask', questions(30))
          assert.deepInclude(taken, {
            ok: true,
            questions: Array.from({ length: 30 }, (_, n) => n + 1),
          })
          const full = yield* countOf(task)
          assert.strictEqual(full, before + 30)
          assert.deepStrictEqual(yield* call(attempt, 'ask', questions(1)), {
            ok: false,
            fault: 'limit',
            message:
              'A run has at most 30 open questions. It has 30 open, and this call asks 1.',
          })
          assert.strictEqual(yield* countOf(task), full)

          // A later run of the task has a limit of its own, and its
          // questions take the next numbers of the task.
          yield* moveTask({
            task,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          yield* confirmOver({ ...attempt, activeMs: 0 })
          const later = yield* claimed
          assert.notStrictEqual(later.run, attempt.run)
          assert.deepStrictEqual(yield* call(later, 'ask', questions(1)), {
            ok: true,
            questions: [31],
            message:
              'Asked as question 31. End your turn now. The answers come in your next turn.',
          })
        }),
      ),
  )
})

describe('whom a question is for', () => {
  it.effect(
    'refuses the whole call when the names make one event too large',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const before = yield* countOf(task)
          const name = 'x'.repeat(defaults.thread.payload)
          const reply = yield* call(attempt, 'ask', {
            questions: [
              { text: 'Which port?' },
              { text: 'Which host?', to: [name] },
            ],
          }).pipe(Effect.provide(AskablePeople.layer([name])))
          assert.deepInclude(reply, { ok: false, fault: 'limit' })
          assert.strictEqual(yield* countOf(task), before)
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'open',
            run: 'running',
          })
        }),
      ),
  )

  it.effect('names the place of a zero character in a recipient', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { attempt } = yield* claimedPlan
        const reply = yield* call(attempt, 'ask', {
          questions: [{ text: 'Which port?', to: ['alice', 'b\u0000ob'] }],
        })
        assert.isFalse(reply.ok)
        if (!reply.ok) assert.include(reply.message, 'questions[0].to[1]')
      }),
    ),
  )

  it.effect(
    'is held by question.asked, the row of the question and the fold, and a question without to names nobody',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const from = yield* countOf(task)
          assert.deepInclude(
            yield* call(attempt, 'ask', {
              questions: [
                { text: 'Which port?', to: ['bob', 'alice'] },
                { text: 'May it?' },
              ],
            }),
            { ok: true, questions: [1, 2] },
          )
          assert.deepStrictEqual(
            (yield* writtenFrom(task, from)).map(({ payload }) => payload),
            [
              { number: 1, text: 'Which port?', to: ['bob', 'alice'] },
              { number: 2, text: 'May it?' },
            ],
          )
          assert.deepStrictEqual(
            yield* owner.query(
              'select number, asked from questions where task = $1 order by number',
              [task],
            ),
            [
              { number: 1, asked: ['bob', 'alice'] },
              { number: 2, asked: null },
            ],
          )
          assert.deepStrictEqual((yield* foldTask(owner, task)).questions, {
            1: { run: attempt.run, state: 'open', to: ['bob', 'alice'] },
            2: { run: attempt.run, state: 'open' },
          })
        }),
      ),
  )

  it.effect(
    'refuses a call whole with cannot_be_asked for a name that is none of the people, after the checks of the arguments and of a kept result, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(attempt, 'ask', {
              questions: [
                { text: 'Which port?', to: ['alice'] },
                { text: 'May it?', to: ['bob', 'carol'] },
              ],
            }),
            {
              ok: false,
              fault: 'cannot_be_asked',
              message:
                'questions[1].to names carol, who cannot be asked. Name only people who can comment on the task, or leave out to.',
            },
          )
          // A repeat is a fault of the arguments, which is checked first.
          assert.deepStrictEqual(
            yield* call(attempt, 'ask', {
              questions: [
                { text: 'Which port?', to: ['carol'] },
                { text: 'May it?', to: ['bob', 'bob'] },
              ],
            }),
            {
              ok: false,
              fault: 'arguments',
              message:
                'questions[1].to names bob twice. Name each person once.',
            },
          )
          assert.deepStrictEqual(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?', to: [] }],
            }),
            {
              ok: false,
              fault: 'arguments',
              message:
                'questions[0].to names nobody. Leave out to for a question for anyone.',
            },
          )
          assert.deepInclude(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?', to: 'alice' }],
            }),
            { ok: false, fault: 'arguments' },
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepStrictEqual(yield* statesOf(task, attempt.run), {
            task: 'open',
            run: 'running',
          })
          yield* submit(attempt, { plan: 'Add GET /health.' })
          assert.deepInclude(
            yield* call(attempt, 'ask', {
              questions: [{ text: 'Which port?', to: ['carol'] }],
            }),
            { ok: false, fault: 'result_kept' },
          )
        }),
      ),
  )
})
