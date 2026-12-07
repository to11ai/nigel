import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { findTask } from '../../src/store/task.ts'
import { ids, insertProject, insertTask, withStore } from '../helpers/store.ts'

describe('finding a task', () => {
  it.effect('finds it by its id and by <project>#<number>', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const second = yield* newId('tsk', DateTime.makeUnsafe(0))
        yield* insertTask(owner, { id: second, number: 42 })
        assert.strictEqual(yield* findTask(app, ids.task), ids.task)
        assert.strictEqual(yield* findTask(app, 'api#1'), ids.task)
        assert.strictEqual(yield* findTask(app, second), second)
        assert.strictEqual(yield* findTask(app, 'api#42'), second)
      }),
    ),
  )

  it.effect('finds the task with the highest number that a task can have', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const last = yield* newId('tsk', DateTime.makeUnsafe(0))
        yield* insertTask(owner, { id: last, number: 2_147_483_647 })
        assert.strictEqual(yield* findTask(app, 'api#2147483647'), last)
      }),
    ),
  )

  it.effect('finds the task of the project that the short form names', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const web = yield* newId('prj', DateTime.makeUnsafe(0))
        const task = yield* newId('tsk', DateTime.makeUnsafe(0))
        yield* insertProject(owner, { id: web, name: 'web' })
        yield* insertTask(owner, { id: task, project: web, number: 1 })
        assert.strictEqual(yield* findTask(app, 'web#1'), task)
        assert.strictEqual(yield* findTask(app, 'api#1'), ids.task)
      }),
    ),
  )

  it.effect.each([
    ['an unknown project', 'web#1'],
    ['an unknown number', 'api#2'],
    ['an unknown id', 'tsk_01m904g9m0fparxt416r4hcvva'],
    ['a number with a leading zero', 'api#01'],
    ['a number above any number of a task', 'api#99999999999'],
    ['the number after the highest number of a task', 'api#2147483648'],
    ['a text of another form', 'api-1'],
    ['a project without a number', 'api#'],
    ['an id of a project', 'prj_01m8xj3jm0ebsacsd61g9d528r'],
    ['an empty text', ''],
  ] as const)('fails with NotFoundError for %s', ([, text]) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(findTask(app, text))
        assert.instanceOf(error, NotFoundError)
        assert.strictEqual(error.what, 'task')
        assert.strictEqual(error.id, text)
      }),
    ),
  )
})
