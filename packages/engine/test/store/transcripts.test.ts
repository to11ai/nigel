import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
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
  return { run: first.run, other: other.run }
})

const statesOf = Effect.gen(function* () {
  return yield* (yield* Database).query(
    'select run, attempt, state from transcripts order by run, attempt',
  )
})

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
        }),
      ),
  )
})
