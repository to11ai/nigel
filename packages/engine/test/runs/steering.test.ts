import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { heartbeat, type SteeringMessage } from '../../src/runs/heartbeat.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { claimed, steer } from '../helpers/runner.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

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
          const beat = (confirmed: ReadonlyArray<number> = []) =>
            heartbeat({
              attempts: [{ run, attempt: 1, activeMs: 1000, confirmed }],
            })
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
              payload: { ids: [2] },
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
              payload: { ids: [2] },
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
            [{ ids: [2] }, { ids: [1] }],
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
                { run: b.run, attempt: 1, activeMs: 0, confirmed: [1] },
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

  it.effect('refuses an id that is no whole number above 0', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        yield* createTask(newTask(project))
        const { run } = yield* claimed
        for (const id of [0, 1.5, -1]) {
          assert.deepInclude(
            yield* Effect.flip(
              heartbeat({
                attempts: [{ run, attempt: 1, activeMs: 0, confirmed: [id] }],
              }),
            ),
            { _tag: 'RunnerInputError', input: 'confirmed' },
          )
        }
      }),
    ),
  )
})
