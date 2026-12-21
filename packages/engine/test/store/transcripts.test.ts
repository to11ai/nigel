import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  deletedTranscripts,
  transcriptDeleted,
  unwantedTranscripts,
} from '../../src/store/transcripts.ts'
import { withTask } from '../../src/store/with-task.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { claim, claimed } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// A run whose first attempt wrote a secret and was given back, and whose
// second attempt `runner-2` holds. A removal of the secret gives up the raw
// transcripts of both. A second task holds a stored transcript.
const givenUp = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id: task } = yield* createTask(newTask(project))
  const first = yield* claimed
  yield* appendEvents({
    run: first.run,
    attempt: first.attempt,
    key: 'k1',
    events: [{ type: 'agent.message', payload: { text: 'A secret.' } }],
  })
  yield* giveBack({ run: first.run, attempt: first.attempt, activeMs: 0 })
  const second = yield* claim({ runner: 'runner-2' })
  assert.deepInclude(second, { run: first.run, attempt: 2 })
  yield* createTask(newTask(project))
  const other = yield* claimed
  const message = (yield* readThread(yield* Database, task)).find(
    ({ type }) => type === 'agent.message',
  )
  yield* removePayload(task, message?.cursor ?? '', 'A secret.', alice)
  return { task, run: first.run, other: other.run }
})

// The number of sessions of this database that wait for a lock.
const waitingForLock = (owner: Database['Service']) =>
  owner
    .query(
      `select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
        where not l.granted and a.datname = current_database()`,
    )
    .pipe(Effect.map(([row]) => Number(row?.n)))

const statesOf = Effect.gen(function* () {
  return yield* (yield* Database).query(
    'select run, attempt, state from transcripts order by run, attempt',
  )
})

it.effect('a raw transcript must name the task of its run', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(chain)
      const { id: task } = yield* createTask(newTask(project))
      const { run } = yield* claimed
      const { id: other } = yield* createTask(newTask(project))
      const insert = `insert into transcripts (run, attempt, task, state)
                      values ($1, 2, $2, 'stored')`
      const error = yield* Effect.flip(app.query(insert, [run, other]))
      assert.strictEqual(error._tag, 'DatabaseError')
      // 23503 is foreign_key_violation.
      assert.strictEqual(error.code, '23503')
      yield* app.query(insert, [run, task])
    }),
  ),
)

describe('the raw transcripts that are not wanted', () => {
  it.effect(
    'are given with the runner that holds each attempt, or none when no runner holds it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { run } = yield* givenUp
          assert.deepStrictEqual(yield* unwantedTranscripts(), [
            { run, attempt: 1, runner: null },
            { run, attempt: 2, runner: 'runner-2' },
          ])
        }),
      ),
  )

  it.effect(
    'leave the list once deleted, and the deleted ones are found among the stored objects',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { run, other } = yield* givenUp
          yield* transcriptDeleted(run, 1)
          // A repeat changes nothing, and a stored row is not set to deleted.
          yield* transcriptDeleted(run, 1)
          yield* transcriptDeleted(other, 1)
          assert.deepStrictEqual(
            yield* statesOf,
            [
              { run, attempt: 1, state: 'deleted' },
              { run, attempt: 2, state: 'unwanted' },
              { run: other, attempt: 1, state: 'stored' },
            ].sort((a, b) => a.run.localeCompare(b.run)),
          )
          assert.deepStrictEqual(yield* unwantedTranscripts(), [
            { run, attempt: 2, runner: 'runner-2' },
          ])
          assert.deepStrictEqual(
            yield* deletedTranscripts([
              { run: other, attempt: 1 },
              { run, attempt: 2 },
              { run, attempt: 1 },
              { run, attempt: 3 },
            ]),
            [{ run, attempt: 1 }],
          )
          assert.deepStrictEqual(yield* deletedTranscripts([]), [])
          // A run with a zero character names nothing, and the other
          // attempts of the list are still answered.
          assert.deepStrictEqual(
            yield* deletedTranscripts([
              { run: 'a\u0000b', attempt: 1 },
              { run, attempt: 1 },
              { run: 'c\u0000d', attempt: 2 },
            ]),
            [{ run, attempt: 1 }],
          )
        }),
      ),
  )

  it.effect(
    'are set to deleted under the lock of their task, without an event',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, run } = yield* givenUp
          const events = (yield* readThread(yield* Database, task)).length
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            withTask(task, () =>
              Effect.andThen(
                Deferred.succeed(locked, undefined),
                Deferred.await(release),
              ),
            ),
          )
          yield* Deferred.await(locked)
          const marked = yield* Deferred.make<void>()
          const mark = yield* Effect.forkChild(
            Effect.andThen(
              transcriptDeleted(run, 1),
              Deferred.succeed(marked, undefined),
            ),
          )
          // The mark waits for the change that holds the task. Why the
          // asserts come after the release: a test that fails while a change
          // holds the task would keep the database from being dropped.
          let waited = false
          while (!waited && !(yield* Deferred.isDone(marked))) {
            waited = (yield* waitingForLock(owner)) > 0
            yield* Effect.yieldNow
          }
          const meanwhile = yield* unwantedTranscripts()
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          yield* Fiber.join(mark)
          assert.isTrue(waited, 'the mark waits for the lock of the task')
          assert.deepStrictEqual(meanwhile, [
            { run, attempt: 1, runner: null },
            { run, attempt: 2, runner: 'runner-2' },
          ])
          assert.deepStrictEqual(yield* unwantedTranscripts(), [
            { run, attempt: 2, runner: 'runner-2' },
          ])
          assert.strictEqual(
            (yield* readThread(yield* Database, task)).length,
            events,
          )
          // An attempt that has no row changes nothing.
          yield* transcriptDeleted(run, 3)
          yield* transcriptDeleted('run_00000000000000000000000000', 1)
          assert.deepStrictEqual(yield* unwantedTranscripts(), [
            { run, attempt: 2, runner: 'runner-2' },
          ])
        }),
      ),
  )
})
