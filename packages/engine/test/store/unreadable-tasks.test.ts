import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import type { Statements } from '../../src/store/database.ts'
import {
  type UnreadableTask,
  unreadableTasks,
} from '../../src/store/unreadable-tasks.ts'
import {
  createProjectAndTask,
  newTask,
  succeed,
  withProcess,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

// One stage: a task finishes when its one run succeeds.
const solo = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

// A comment of the task whose version or type was changed by hand to one that
// the registry lacks.
const unknownEvent = (
  owner: Statements,
  task: string,
  change: { readonly type?: string; readonly v?: number },
) =>
  Effect.gen(function* () {
    const event = yield* comment(task, 'first')
    const set = (type: string, v: number) =>
      owner.query(
        `update events set type = $3, v = $4 where task = $1 and cursor = $2`,
        [task, event.cursor, type, v],
      )
    yield* Effect.acquireRelease(
      set(change.type ?? event.type, change.v ?? event.v),
      () => set(event.type, event.v).pipe(Effect.orDie),
    )
  })

describe('the tasks that the engine cannot read', () => {
  it.effect('are none when every task that has not ended can be read', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* comment(task, 'first')
        assert.deepStrictEqual(yield* unreadableTasks(app), [])
      }),
    ),
  )

  it.effect(
    'are each task that has not ended with a snapshot of another schema version or an event that the registry lacks',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const web = yield* applyFiles(
            named(withProcess(yield* fixtureFiles, solo), 'web'),
          )
          const old = web.project
          const created = (into: string) =>
            Effect.map(createTask(newTask(into)), ({ id }) => id)
          // Why first: a claim takes the run of the oldest task.
          const finished = yield* created(old)
          yield* succeed(finished, {})
          const oldSchema = yield* created(old)
          const both = yield* created(old)
          const { project, task: readable } = yield* createProjectAndTask
          // No apply writes a schema version that this engine does not read.
          yield* owner.query(
            `update definitions set schema_version = 'v0' where project = $1`,
            [old],
          )
          const newerEvent = yield* created(project)
          yield* unknownEvent(owner, newerEvent, { v: 2 })
          const unknownType = yield* created(project)
          yield* unknownEvent(owner, unknownType, { type: 'later.type' })
          yield* unknownEvent(owner, both, { v: 2 })

          // Neither a task that has ended nor a task that can be read.
          const cancelled = yield* created(project)
          yield* cancelTask({ task: cancelled, writer: 'person', actor: alice })
          yield* unknownEvent(owner, cancelled, { v: 2 })
          yield* comment(readable, 'first')

          const expected: Array<UnreadableTask> = [
            { task: oldSchema, reason: 'schema_version', version: 'v0' },
            { task: newerEvent, reason: 'event', type: 'comment.added', v: 2 },
            { task: unknownType, reason: 'event', type: 'later.type', v: 1 },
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
