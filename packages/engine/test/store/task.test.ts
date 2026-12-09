import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { findTask } from '../../src/store/task.ts'
import {
  applyProcess,
  chain,
  createProjectAndTask,
  newTask,
  withProcess,
} from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'

describe('finding a task', () => {
  it.effect('finds it by its id and by <project>#<number>', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        let second = task
        // The engine numbers the tasks of a project in turn, up to 42.
        for (let number = 2; number <= 42; number++) {
          second = (yield* createTask(newTask(project))).id
        }
        assert.strictEqual(yield* findTask(app, task), task)
        assert.strictEqual(yield* findTask(app, 'issue-to-pr#1'), task)
        assert.strictEqual(yield* findTask(app, second), second)
        assert.strictEqual(yield* findTask(app, 'issue-to-pr#42'), second)
      }),
    ),
  )

  it.effect('finds the task with the highest number that a task can have', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const last = yield* newId('tsk', DateTime.makeUnsafe(0))
        // The engine numbers the tasks from 1, and never reaches the highest.
        yield* owner.query(
          `insert into tasks
             (id, project, number, definition_version, title, inputs, state,
              created_at, updated_at)
           values ($1, $2, 2147483647, 1, 'Add a health check', $3, 'open',
                   $4, $4)`,
          [
            last,
            project,
            JSON.stringify({ body: '', trust: 'person' }),
            new Date(0),
          ],
        )
        yield* byHand(owner, last, 'the engine never gives the highest number')
        assert.strictEqual(yield* findTask(app, 'issue-to-pr#2147483647'), last)
      }),
    ),
  )

  it.effect('finds the task of the project that the short form names', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const web = yield* applyFiles(
          named(withProcess(yield* fixtureFiles, chain), 'web'),
        )
        const other = yield* createTask(newTask(web.project))
        assert.strictEqual(yield* findTask(app, 'web#1'), other.id)
        assert.strictEqual(yield* findTask(app, 'issue-to-pr#1'), task)
      }),
    ),
  )

  it.effect.each([
    ['an unknown project', () => 'web#1'],
    ['an unknown number', () => 'issue-to-pr#2'],
    ['an unknown id', () => 'tsk_01m904g9m0fparxt416r4hcvva'],
    ['a number with a leading zero', () => 'issue-to-pr#01'],
    ['a number above any number of a task', () => 'issue-to-pr#99999999999'],
    [
      'the number after the highest number of a task',
      () => 'issue-to-pr#2147483648',
    ],
    ['a text of another form', () => 'issue-to-pr-1'],
    ['a project without a number', () => 'issue-to-pr#'],
    ['an id of a project', (project: string) => project],
    ['an empty text', () => ''],
  ] as const)('fails with NotFoundError for %s', ([, textOf]) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* createProjectAndTask
        const text = textOf(project)
        const error = yield* Effect.flip(findTask(app, text))
        assert.instanceOf(error, NotFoundError)
        assert.strictEqual(error.what, 'task')
        assert.strictEqual(error.id, text)
      }),
    ),
  )
})
