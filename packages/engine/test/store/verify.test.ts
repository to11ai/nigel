import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { CursorError, cursorOf } from '../../src/store/cursor.ts'
import type { Statements } from '../../src/store/database.ts'
import { newId } from '../../src/store/ids.ts'
import { threadHead, verifyThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask, newTask, queuedRun } from '../helpers/engine.ts'
import { byHand as leftOut } from '../helpers/fold.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

// The number of events that the engine writes when it creates a task:
// `task.created`, `stage.entered` and `run.queued`.
const created = 3

// Three comments of alice, in three changes.
const threeComments = (task: string) =>
  Effect.gen(function* () {
    const first = yield* comment(task, 'first')
    const second = yield* comment(task, 'second')
    const third = yield* comment(task, 'third')
    return [first, second, third] as const
  })

// A change by hand, as a fault or an attacker would make it.
const byHand = (
  owner: Statements,
  task: string,
  statement: string,
  cursor: string,
  parameters: ReadonlyArray<unknown> = [],
) =>
  owner.query(`${statement} where task = $1 and cursor = $2`, [
    task,
    cursor,
    ...parameters,
  ])

describe('the check of a thread', () => {
  it.effect('gives the number of events of a thread that fits', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: true,
          events: created,
        })
        yield* threeComments(task)
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: true,
          events: created + 3,
        })
      }),
    ),
  )

  it.effect('reads a thread of more than one page', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        // The events of the engine and the comments fill a page and one
        // more.
        yield* withTask(task, ({ append }) =>
          Effect.forEach(
            Array.from({ length: 501 - created }, (_, index) => `${index}`),
            (text) =>
              append({
                type: 'comment.added',
                payload: { text },
                actor: alice,
              }),
          ),
        )
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: true,
          events: 501,
        })
      }),
    ),
  )

  it.effect('names an event whose payload was changed by hand', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [, second] = yield* threeComments(task)
        yield* byHand(
          owner,
          task,
          `update events set payload = '{"text":"changed"}'`,
          second.cursor,
        )
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: second.cursor,
          type: 'comment.added',
          field: 'payload_hash',
        })
      }),
    ),
  )

  it.effect('names an event that is not removed and has no salt', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [first] = yield* threeComments(task)
        yield* byHand(
          owner,
          task,
          'update events set salt = null',
          first.cursor,
        )
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: first.cursor,
          type: 'comment.added',
          field: 'payload_hash',
        })
      }),
    ),
  )

  it.effect('names the event after one that was taken out', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [, second, third] = yield* threeComments(task)
        yield* byHand(owner, task, 'delete from events', second.cursor)
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: third.cursor,
          type: 'comment.added',
          field: 'prev_hash',
        })
      }),
    ),
  )

  // Why: the hashes cover the cursor of an event and not the place of its
  // row. A row that was moved would pass every hash, and a client that reads
  // on after its cursor would get the same event again.
  it.effect('names an event that was moved to another place', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [, , third] = yield* threeComments(task)
        yield* byHand(
          owner,
          task,
          'update events set position = position + 1',
          third.cursor,
        )
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: third.cursor,
          type: 'comment.added',
          field: 'cursor',
        })
      }),
    ),
  )

  it.effect('names an event whose actor was changed', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [, second] = yield* threeComments(task)
        yield* byHand(
          owner,
          task,
          `update events set actor = '{"kind":"user","id":"bob","name":"bob"}'`,
          second.cursor,
        )
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: second.cursor,
          type: 'comment.added',
          field: 'hash',
        })
      }),
    ),
  )

  it.effect('names an event of a recipe that this engine does not know', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [first] = yield* threeComments(task)
        yield* byHand(owner, task, 'update events set hash_v = 2', first.cursor)
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: false,
          cursor: first.cursor,
          type: 'comment.added',
          field: 'hash',
        })
      }),
    ),
  )

  it.effect('names the first event that does not fit', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [, second, third] = yield* threeComments(task)
        yield* byHand(
          owner,
          task,
          `update events set actor = '{"kind":"user","id":"bob"}'`,
          third.cursor,
        )
        yield* byHand(
          owner,
          task,
          `update events set payload = '{"text":"changed"}'`,
          second.cursor,
        )
        const verdict = yield* verifyThread(app, task)
        assert.isFalse(verdict.fits)
        assert.strictEqual(verdict.fits ? '' : verdict.cursor, second.cursor)
      }),
    ),
  )
})

describe('the head of a thread', () => {
  it.effect(
    'is the task, the cursor and the hash of its newest process event',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const { project, task } = yield* createProjectAndTask
          const empty = yield* newId('tsk', DateTime.makeUnsafe(0))
          // The engine writes events when it creates a task, so a task
          // without events is made by hand.
          yield* owner.query(
            `insert into tasks
               (id, project, number, definition_version, title, inputs,
                state, created_at, updated_at)
             values ($1, $2, 2, 1, 'Add a health check', $3, 'open', $4, $4)`,
            [
              empty,
              project,
              JSON.stringify({ body: '', trust: 'person' }),
              new Date(0),
            ],
          )
          yield* leftOut(owner, empty, 'the task has no thread')
          assert.isUndefined(yield* threadHead(app, empty))
          assert.deepStrictEqual(yield* verifyThread(app, empty), {
            fits: true,
            events: 0,
          })
          const run = yield* queuedRun(task)
          const [, , third] = yield* threeComments(task)
          // A stream event by hand after it, which is not the head.
          yield* owner.query(
            `insert into events
             (task, position, cursor, class, type, v, actor, trust, run,
              attempt, payload, salt, payload_hash, prev_hash, hash_v, hash, at)
           values ($1, 10, $2, 'stream', 'agent.message', 1,
                   '{"kind":"agent","id":"planner"}', 'agent', $3, 1,
                   '{"text":"x"}', $4, $5, $5, 1, $5, $6)`,
            [
              task,
              cursorOf(task, 10),
              run,
              '0'.repeat(32),
              'a'.repeat(64),
              new Date(0),
            ],
          )
          assert.deepStrictEqual(yield* threadHead(app, task), {
            task: task,
            cursor: third.cursor,
            hash: third.hash,
          })
        }),
      ),
  )

  it.effect('sees the events of the transaction that reads it', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { event, head } = yield* withTask(task, ({ tx, append }) =>
          Effect.gen(function* () {
            const event = yield* append({
              type: 'comment.added',
              payload: { text: 'first' },
              actor: alice,
            })
            return { event, head: yield* threadHead(tx, task) }
          }),
        )
        assert.deepStrictEqual(head, {
          task: task,
          cursor: event.cursor,
          hash: event.hash,
        })
      }),
    ),
  )

  it.effect(
    'shows that a thread lost its last events, which the check alone does not',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const [, second, third] = yield* threeComments(task)
          const head = yield* threadHead(app, task)
          if (head === undefined) return assert.fail('the thread has a head')
          yield* owner.query(
            'delete from events where task = $1 and cursor = any($2)',
            [task, [second.cursor, third.cursor]],
          )
          assert.deepStrictEqual(yield* verifyThread(app, task), {
            fits: true,
            events: created + 1,
          })
          assert.deepStrictEqual(yield* verifyThread(app, task, head), {
            fits: false,
            cursor: head.cursor,
            field: 'head',
          })
        }),
      ),
  )

  it.effect('fails the check with another hash at its cursor', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [first, , third] = yield* threeComments(task)
        assert.deepStrictEqual(
          yield* verifyThread(app, task, {
            cursor: third.cursor,
            hash: third.hash,
          }),
          { fits: true, events: created + 3 },
        )
        assert.deepStrictEqual(
          yield* verifyThread(app, task, {
            cursor: third.cursor,
            hash: first.hash,
          }),
          {
            fits: false,
            cursor: third.cursor,
            type: 'comment.added',
            field: 'head',
          },
        )
      }),
    ),
  )

  it.effect(
    'with a cursor that the task did not give fails with CursorError',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project, task } = yield* createProjectAndTask
          const [first] = yield* threeComments(task)
          const other = yield* createTask(newTask(project))
          const elsewhere = yield* comment(other.id, 'elsewhere')
          for (const cursor of [elsewhere.cursor, 'e3.00000000', 'third']) {
            const error = yield* Effect.flip(
              verifyThread(app, task, { cursor, hash: first.hash }),
            )
            assert.instanceOf(error, CursorError)
          }
        }),
      ),
  )
})
