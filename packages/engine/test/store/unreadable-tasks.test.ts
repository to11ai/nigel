import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import type { Statements } from '../../src/store/database.ts'
import { newId } from '../../src/store/ids.ts'
import {
  type UnreadableTask,
  unreadableTasks,
} from '../../src/store/unreadable-tasks.ts'
import {
  comment,
  ids,
  insertProject,
  insertTask,
  withStore,
} from '../helpers/store.ts'

// A task in a project, both made by hand, in a state of its own.
const taskIn = (
  owner: Statements,
  project: string,
  state: 'open' | 'finished' | 'cancelled' = 'open',
) =>
  Effect.gen(function* () {
    const task = yield* newId('tsk', DateTime.makeUnsafe(0))
    const [last] = yield* owner.query(
      'select coalesce(max(number), 0) + 1 as number from tasks where project = $1',
      [project],
    )
    yield* insertTask(owner, {
      id: task,
      project,
      number: Number(last?.number),
    })
    yield* owner.query('update tasks set state = $2 where id = $1', [
      task,
      state,
    ])
    return task
  })

// A comment of the task whose version or type was changed by hand to one that
// the registry lacks.
const unknownEvent = (
  owner: Statements,
  task: string,
  change: { readonly type?: string; readonly v?: number },
) =>
  Effect.gen(function* () {
    const event = yield* comment('first', task)
    yield* owner.query(
      `update events set type = coalesce($3, type), v = coalesce($4, v)
        where task = $1 and cursor = $2`,
      [task, event.cursor, change.type ?? null, change.v ?? null],
    )
  })

describe('the tasks that the engine cannot read', () => {
  it.effect('are none when every task that has not ended can be read', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* comment('first')
        assert.deepStrictEqual(yield* unreadableTasks(app), [])
      }),
    ),
  )

  it.effect(
    'are each task that has not ended with a snapshot of another schema version or an event that the registry lacks',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const old = yield* newId('prj', DateTime.makeUnsafe(0))
          yield* insertProject(owner, { id: old, name: 'web' })
          yield* owner.query(
            `update definitions set schema_version = 'v0' where project = $1`,
            [old],
          )
          const oldSchema = yield* taskIn(owner, old)
          const newerEvent = yield* taskIn(owner, ids.project)
          yield* unknownEvent(owner, newerEvent, { v: 2 })
          const unknownType = yield* taskIn(owner, ids.project, 'open')
          yield* unknownEvent(owner, unknownType, { type: 'gate.opened' })
          const both = yield* taskIn(owner, old)
          yield* unknownEvent(owner, both, { v: 2 })

          // Neither a task that has ended nor a task that can be read.
          yield* taskIn(owner, old, 'finished')
          const cancelled = yield* taskIn(owner, ids.project, 'cancelled')
          yield* unknownEvent(owner, cancelled, { v: 2 })
          yield* comment('first')

          const expected: Array<UnreadableTask> = [
            { task: oldSchema, reason: 'schema_version', version: 'v0' },
            { task: newerEvent, reason: 'event', type: 'comment.added', v: 2 },
            { task: unknownType, reason: 'event', type: 'gate.opened', v: 1 },
            { task: both, reason: 'schema_version', version: 'v0' },
            { task: both, reason: 'event', type: 'comment.added', v: 2 },
          ]
          assert.deepStrictEqual(
            yield* unreadableTasks(app),
            expected.toSorted((a, b) =>
              a.task === b.task ? 0 : a.task < b.task ? -1 : 1,
            ),
          )
        }),
      ),
  )
})
