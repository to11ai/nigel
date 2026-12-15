import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { readSteering } from '../../src/engine/steering.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat, type SteeringMessage } from '../../src/runs/heartbeat.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { call, claimed, passing, steer } from '../helpers/runner.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

const byAlice = { writer: 'person', actor: alice } as const

// The steering rows of a run, read as the owner, by their number.
const rowsOf = (owner: Statements, run: string) =>
  Effect.map(
    owner.query(
      `select number, handed_at, delivered_at from steering
        where run = $1 order by number`,
      [run],
    ),
    (rows) =>
      rows.map(({ number, handed_at, delivered_at }) => ({
        number,
        handed: (handed_at as Date | null)?.getTime() ?? null,
        delivered: (delivered_at as Date | null)?.getTime() ?? null,
      })),
  )

const delivered = (task: string) =>
  Effect.map(
    Effect.flatMap(Database, (db) => readThread(db, task)),
    (events) =>
      events
        .filter(({ type }) => type === 'steering.delivered')
        .map(({ payload, actor, run, attempt }) => ({
          payload,
          actor,
          run,
          attempt,
        })),
  )

describe('a steering message', () => {
  it.effect(
    'comes with each heartbeat in its order until it is confirmed, and is handed once',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const { run } = yield* claimed
          const beat = (ids: ReadonlyArray<number> = []) =>
            heartbeat({
              attempts: [
                {
                  run,
                  attempt: 1,
                  activeMs: 1000,
                  confirmed: ids.map((id) => ({ id, way: 'next_turn' })),
                },
              ],
            })
          const redirect = {
            messages: [{ id: 2, kind: 'redirect', way: 'next_turn' }],
          }
          assert.deepStrictEqual(yield* beat(), [
            { run, attempt: 1, alive: true, steering: [] },
          ])
          // Written in an order that is not that of their numbers.
          yield* steer(owner, {
            task,
            run,
            number: 2,
            kind: 'redirect',
            text: 'Use port 80.',
          })
          yield* steer(owner, {
            task,
            run,
            number: 1,
            kind: 'comment',
            text: 'Comment from alice: hi',
          })
          yield* TestClock.adjust('10 seconds')
          const both: Array<SteeringMessage> = [
            { id: 1, kind: 'comment', text: 'Comment from alice: hi' },
            { id: 2, kind: 'redirect', text: 'Use port 80.' },
          ]
          assert.deepStrictEqual(yield* beat(), [
            { run, attempt: 1, alive: true, steering: both },
          ])
          // The answer was lost: the next heartbeat brings both again, and
          // they keep the time at which they were first handed.
          yield* TestClock.adjust('10 seconds')
          assert.deepStrictEqual(yield* beat(), [
            { run, attempt: 1, alive: true, steering: both },
          ])
          assert.deepStrictEqual(yield* rowsOf(owner, run), [
            { number: 1, handed: 10_000, delivered: null },
            { number: 2, handed: 10_000, delivered: null },
          ])
          assert.deepStrictEqual(yield* delivered(task), [])
          const fold = yield* foldTask(yield* Database, task)
          // The runner carried out the second one.
          yield* TestClock.adjust('10 seconds')
          assert.deepStrictEqual(yield* beat([2]), [
            { run, attempt: 1, alive: true, steering: both.slice(0, 1) },
          ])
          assert.deepStrictEqual(yield* rowsOf(owner, run), [
            { number: 1, handed: 10_000, delivered: null },
            { number: 2, handed: 10_000, delivered: 30_000 },
          ])
          assert.deepStrictEqual(yield* delivered(task), [
            {
              payload: redirect,
              actor: { kind: 'runner', id: 'runner-1' },
              run,
              attempt: 1,
            },
          ])
          assert.deepStrictEqual(yield* foldTask(yield* Database, task), fold)
          // A second confirmation of 2, and ids that the run never had, also
          // one above the largest integer of the database, change nothing.
          yield* TestClock.adjust('10 seconds')
          yield* beat([2, 7, 2 ** 31])
          assert.deepStrictEqual(yield* delivered(task), [
            {
              payload: redirect,
              actor: { kind: 'runner', id: 'runner-1' },
              run,
              attempt: 1,
            },
          ])
          assert.deepStrictEqual(yield* beat([1]), [
            { run, attempt: 1, alive: true, steering: [] },
          ])
          assert.deepStrictEqual(
            (yield* delivered(task)).map(({ payload }) => payload),
            [
              redirect,
              { messages: [{ id: 1, kind: 'comment', way: 'next_turn' }] },
            ],
          )
          // A message that no heartbeat handed yet cannot be confirmed: the
          // runner has not seen it.
          yield* steer(owner, {
            task,
            run,
            number: 3,
            kind: 'comment',
            text: 'Comment from alice: later',
          })
          assert.deepStrictEqual(yield* beat([3]), [
            {
              run,
              attempt: 1,
              alive: true,
              steering: [
                { id: 3, kind: 'comment', text: 'Comment from alice: later' },
              ],
            },
          ])
          assert.strictEqual((yield* delivered(task)).length, 2)
        }),
      ),
    { tags: ['tied-time'] },
  )

  it.effect('is not answered once a removal emptied its text', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id: task } = yield* createTask(newTask(project))
        const { run } = yield* claimed
        const held = yield* comment(task, 'the key is 1234')
        yield* steer(owner, {
          task,
          run,
          number: 1,
          kind: 'comment',
          text: 'Comment from alice: the key is 1234',
          events: [held.cursor],
        })
        yield* removePayload(task, held.cursor, 'A secret leaked.', alice)
        assert.deepStrictEqual(
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] }),
          [{ run, attempt: 1, alive: true, steering: [] }],
        )
      }),
    ),
  )

  it.effect(
    'comes only to a live attempt of its own run, and a dead attempt confirms nothing',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const first = yield* createTask(newTask(project))
          const a = yield* claimed
          const second = yield* createTask(newTask(project))
          const b = yield* claimed
          yield* steer(owner, {
            task: first.id,
            run: a.run,
            number: 1,
            kind: 'comment',
            text: 'for a',
          })
          yield* steer(owner, {
            task: second.id,
            run: b.run,
            number: 1,
            kind: 'comment',
            text: 'for b',
          })
          assert.deepStrictEqual(
            yield* heartbeat({
              attempts: [
                { run: a.run, attempt: 1, activeMs: 0 },
                { run: b.run, attempt: 1, activeMs: 0 },
              ],
            }),
            [
              {
                run: a.run,
                attempt: 1,
                alive: true,
                steering: [{ id: 1, kind: 'comment', text: 'for a' }],
              },
              {
                run: b.run,
                attempt: 1,
                alive: true,
                steering: [{ id: 1, kind: 'comment', text: 'for b' }],
              },
            ],
          )
          yield* moveTask({
            task: second.id,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          // The move ended the attempt and marked the message at its time.
          yield* TestClock.adjust('10 seconds')
          assert.deepStrictEqual(
            yield* heartbeat({
              attempts: [
                {
                  run: b.run,
                  attempt: 1,
                  activeMs: 0,
                  confirmed: [{ id: 1, way: 'next_turn' }],
                },
              ],
            }),
            [{ run: b.run, attempt: 1, alive: false, why: 'ended' }],
          )
          assert.deepInclude((yield* rowsOf(owner, b.run))[0], {
            delivered: 0,
          })
          assert.deepStrictEqual(yield* delivered(second.id), [])
        }),
      ),
  )

  it.effect('belongs to the task of its run', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        yield* createTask(newTask(project))
        yield* createTask(newTask(project))
        const a = yield* claimed
        const b = yield* claimed
        const insert = (task: string) =>
          app.query(
            `insert into steering (task, run, number, kind, text)
             values ($1, $2, 1, 'comment', 'hi')`,
            [task, b.run],
          )
        const refused = yield* Effect.flip(insert(a.task))
        assert.strictEqual(refused._tag, 'DatabaseError')
        yield* insert(b.task)
        yield* byHand(app, b.task, 'a steering message is written by hand')
      }),
    ),
  )

  it.effect(
    'refuses the whole heartbeat for an invalid id or delivery way',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const { run } = yield* claimed
          yield* commentTask({ task, text: 'Use port 8080.', ...byAlice })
          const beat = { run, attempt: 1, activeMs: 0 }
          const handed = yield* heartbeat({ attempts: [beat] })
          const before = yield* readThread(yield* Database, task)
          // The first message of each heartbeat fits, so a heartbeat that
          // judged its messages one by one would deliver it.
          const faults = [
            { id: 0, way: 'next_turn' },
            { id: 1.5, way: 'next_turn' },
            { id: -1, way: 'next_turn' },
            { id: 1, way: 'later' },
            { id: 1, way: 'next_turn\0' },
            { id: 1, way: '' },
          ]
          for (const fault of faults) {
            assert.deepInclude(
              yield* Effect.flip(
                heartbeat({
                  attempts: [
                    {
                      ...beat,
                      confirmed: [{ id: 1, way: 'during_turn' }, fault],
                    },
                  ],
                }),
              ),
              { _tag: 'RunnerInputError', input: 'confirmed' },
              JSON.stringify(fault),
            )
          }
          assert.deepStrictEqual(yield* heartbeat({ attempts: [beat] }), handed)
          assert.deepStrictEqual(
            yield* readThread(yield* Database, task),
            before,
          )
        }),
      ),
  )
})

describe('a confirmation', () => {
  it.effect(
    'belongs only to the named run and task, even when another run uses the same id',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const { run } = yield* claimed
          const beat = { run, attempt: 1, activeMs: 0 }
          yield* commentTask({ task, text: 'First.', ...byAlice })
          yield* heartbeat({ attempts: [beat] })
          yield* heartbeat({
            attempts: [{ ...beat, confirmed: [{ id: 1, way: 'next_turn' }] }],
          })
          yield* moveTask({ task, stage: 'plan', ...byAlice })
          yield* confirmOver(beat)
          const second = yield* claimed
          yield* commentTask({ task, text: 'Second.', ...byAlice })
          const other = yield* createTask(newTask(project))
          assert.deepStrictEqual(yield* readSteering({ task: other.id }), [])
          assert.deepInclude(
            yield* Effect.flip(readSteering({ task: 'tsk_missing' })),
            { _tag: 'NotFoundError', what: 'task' },
          )
          const messages = yield* readSteering({ task })
          assert.deepInclude(
            messages.find((m) => m.run === run),
            { id: 1, state: 'delivered', way: 'next_turn' },
          )
          assert.deepInclude(
            messages.find((m) => m.run === second.run),
            { id: 1, state: 'queued' },
          )
        }),
      ),
  )

  for (const end of ['lease loss', 'give-back']) {
    it.effect(
      `distinguishes delivery from retirement after ${end} and a new claim`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { project } = yield* applyProcess(chain)
            const { id: task } = yield* createTask(newTask(project))
            const { run } = yield* claimed
            const beat = { run, attempt: 1, activeMs: 0 }
            yield* commentTask({ task, text: 'First.', ...byAlice })
            yield* commentTask({ task, text: 'Second.', ...byAlice })
            yield* heartbeat({ attempts: [beat] })
            yield* heartbeat({
              attempts: [
                { ...beat, confirmed: [{ id: 1, way: 'during_turn' }] },
              ],
            })
            yield* commentTask({ task, text: 'Never offered.', ...byAlice })
            if (end === 'lease loss') yield* passing('75 seconds')
            else yield* giveBack(beat)
            const read = readSteering({ task })
            const retired = yield* read
            assert.deepStrictEqual(
              retired.map(({ state }) => state),
              [
                'delivered',
                'unconfirmed_at_attempt_end',
                'unconfirmed_at_attempt_end',
              ],
            )
            assert.deepInclude(retired[0], { run, id: 1, way: 'during_turn' })
            assert.deepInclude(yield* claimed, { run, attempt: 2 })
            for (const attempt of [1, 2]) {
              yield* heartbeat({
                attempts: [
                  {
                    ...beat,
                    attempt,
                    confirmed: [{ id: 2, way: 'next_turn' }],
                  },
                ],
              })
            }
            assert.deepStrictEqual(yield* read, retired)
          }),
        ),
    )
  }

  it.effect(
    'says for each message of a person whether it joined the running turn or started the next one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const { run } = attempt
          yield* call(attempt, 'ask', { questions: [{ text: 'Which port?' }] })
          yield* answerQuestion({
            task,
            question: 1,
            text: '8080.',
            ...byAlice,
          })
          yield* commentTask({ task, text: 'Keep it small.', ...byAlice })
          yield* redirectTask({ task, run, text: 'Use port 80.', ...byAlice })
          const thread = yield* readThread(yield* Database, task)
          const cursors = (...types: string[]) =>
            thread
              .filter(({ type }) => types.includes(type))
              .map(({ cursor }) => cursor)
          const messages = [
            {
              run,
              id: 1,
              kind: 'answers',
              events: cursors('question.asked', 'question.answered'),
            },
            { run, id: 2, kind: 'comment', events: cursors('comment.added') },
            {
              run,
              id: 3,
              kind: 'redirect',
              events: cursors('redirect.requested'),
            },
          ] as const
          const read = readSteering({ task })
          assert.deepStrictEqual(
            yield* read,
            messages.map((message) => ({ ...message, state: 'queued' })),
          )
          yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 0 }] })
          const pending = messages.map((message) => ({
            ...message,
            state: 'pending' as const,
          }))
          assert.deepStrictEqual(yield* read, pending)
          const [handed] = yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 0 }],
          })
          assert.deepStrictEqual(yield* read, pending)
          assert.deepStrictEqual(
            handed?.alive
              ? handed.steering.map(({ id, kind }) => [id, kind])
              : [],
            [
              [1, 'answers'],
              [2, 'comment'],
              [3, 'redirect'],
            ],
          )
          const fold = yield* foldTask(yield* Database, task)
          // Named out of the order of their ids, each with another way than
          // its neighbour.
          assert.deepStrictEqual(
            yield* heartbeat({
              attempts: [
                {
                  run,
                  attempt: 1,
                  activeMs: 0,
                  confirmed: [
                    { id: 3, way: 'next_turn' },
                    { id: 2, way: 'during_turn' },
                    { id: 1, way: 'next_turn' },
                    { id: 2, way: 'next_turn' },
                  ],
                },
              ],
            }),
            [{ run, attempt: 1, alive: true, steering: [] }],
          )
          // A second confirmation with another way changes nothing.
          yield* heartbeat({
            attempts: [
              {
                run,
                attempt: 1,
                activeMs: 0,
                confirmed: [{ id: 2, way: 'next_turn' }],
              },
            ],
          })
          assert.deepStrictEqual(yield* read, [
            { ...messages[0], state: 'delivered', way: 'next_turn' },
            { ...messages[1], state: 'delivered', way: 'during_turn' },
            { ...messages[2], state: 'delivered', way: 'next_turn' },
          ])
          assert.deepStrictEqual(yield* delivered(task), [
            {
              payload: {
                messages: [
                  { id: 1, kind: 'answers', way: 'next_turn' },
                  { id: 2, kind: 'comment', way: 'during_turn' },
                  { id: 3, kind: 'redirect', way: 'next_turn' },
                ],
              },
              actor: { kind: 'runner', id: 'runner-1' },
              run,
              attempt: 1,
            },
          ])
          assert.deepStrictEqual(yield* foldTask(yield* Database, task), fold)
          const receipt = (yield* readThread(yield* Database, task)).find(
            (event) => event.type === 'steering.delivered',
          )
          assert.isDefined(receipt)
          const before = yield* read
          yield* removePayload(
            task,
            receipt.cursor,
            'Remove the receipt payload.',
            alice,
          )
          assert.deepStrictEqual(yield* read, before)
          const answer = cursors('question.answered')[0]
          assert.isDefined(answer)
          yield* removePayload(task, answer, 'Remove one source.', alice)
          assert.deepStrictEqual(yield* read, [
            { ...messages[0], state: 'removed' },
            ...before.slice(1),
          ])
        }),
      ),
  )
})
