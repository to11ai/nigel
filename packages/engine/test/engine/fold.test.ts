import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask, succeed } from '../helpers/engine.ts'
import { byHand, driftOf } from '../helpers/fold.ts'
import { alice, withStore } from '../helpers/store.ts'

describe('the fold of a thread', () => {
  it.effect('gives the rows of a task whose result was removed', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Add GET /health.' })
        const thread = yield* readThread(yield* Database, id)
        const ended = thread.find(({ type }) => type === 'run.ended')
        yield* removePayload(id, ended?.cursor ?? '', 'A secret.', alice)
        const folded = yield* foldTask(database.app, id)
        assert.deepStrictEqual(folded.results, {})
        assert.strictEqual(folded.verdicts.plan, 'passed')
        assert.strictEqual(folded.stage, 'implement')
        assert.deepStrictEqual(yield* driftOf(database.owner), [])
      }),
    ),
  )

  it.effect(
    'names the task and the column of a row that a test changed by hand without saying so',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          assert.deepStrictEqual(yield* driftOf(database.owner), [])
          yield* database.owner.query(
            `update tasks set stage = 'check' where id = $1`,
            [id],
          )
          const [drift, ...more] = yield* driftOf(database.owner)
          assert.deepStrictEqual(more, [])
          assert.include(drift, id)
          assert.include(
            drift,
            'stage: the row holds "check", the fold gives "plan"',
          )
          // The rest of the test says so, and the check at the end leaves
          // the task out.
          yield* byHand(database.owner, id, 'this test changes the stage')
          assert.deepStrictEqual(yield* driftOf(database.owner), [])
        }),
      ),
  )
})
