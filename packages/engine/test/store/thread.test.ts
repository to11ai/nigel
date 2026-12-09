import { assert, describe, it } from '@effect/vitest'
import { Cause, DateTime, Effect, Exit } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { CursorError, cursorOf } from '../../src/store/cursor.ts'
import { newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask, newTask, queuedRun } from '../helpers/engine.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

describe('reading a thread', () => {
  it.effect('reads after a cursor, oldest first', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const before = yield* readThread(app, task)
        const first = yield* comment(task, 'first')
        const second = yield* comment(task, 'second')
        const third = yield* comment(task, 'third')
        assert.deepStrictEqual(yield* readThread(app, task), [
          ...before,
          first,
          second,
          third,
        ])
        assert.deepStrictEqual(
          yield* readThread(app, task, { after: first.cursor }),
          [second, third],
        )
        assert.deepStrictEqual(
          yield* readThread(app, task, { after: third.cursor }),
          [],
        )
      }),
    ),
  )

  it.effect(
    'reads in pages of 500 events, and the next page names the last of the page before',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const before = (yield* readThread(app, task)).length
          // The events of the engine and the comments fill a page and one
          // more.
          yield* withTask(task, ({ append }) =>
            Effect.forEach(
              Array.from({ length: 501 - before }, (_, index) => `${index}`),
              (text) =>
                append({
                  type: 'comment.added',
                  payload: { text },
                  actor: alice,
                }),
            ),
          )
          const page = yield* readThread(app, task)
          assert.strictEqual(page.length, 500)
          const last = page[499]
          const next = yield* readThread(app, task, { after: last?.cursor })
          assert.deepStrictEqual(
            next.map((event) => event.payload),
            [{ text: `${500 - before}` }],
          )
          assert.strictEqual(next[0]?.prev_hash, last?.hash)
        }),
      ),
  )

  it.effect('reads a page of the size that the caller gives', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [created, entered] = yield* readThread(app, task)
        yield* comment(task, 'first')
        yield* comment(task, 'second')
        assert.deepStrictEqual(yield* readThread(app, task, { limit: 2 }), [
          created,
          entered,
        ])
      }),
    ),
  )

  // Why: the size of a page reaches the database as it is. A caller that
  // passes on what a client sent would let one read hold a whole thread.
  it.effect.each([0, -1, 1.5, 501, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a page of %s events with a defect that names the size',
    (limit) =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          yield* comment(task, 'first')
          const exit = yield* Effect.exit(readThread(app, task, { limit }))
          assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
          if (Exit.isFailure(exit)) {
            const { message } = Cause.squash(exit.cause) as Error
            assert.include(message, `${limit}`)
            assert.include(message, '500')
          }
        }),
      ),
  )

  it.effect('reads a page of one event and of 500', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [created] = yield* readThread(app, task)
        yield* comment(task, 'first')
        yield* comment(task, 'second')
        assert.deepStrictEqual(yield* readThread(app, task, { limit: 1 }), [
          created,
        ])
        const page = yield* readThread(app, task, { limit: 500 })
        assert.strictEqual(page.length, 5)
      }),
    ),
  )

  it.effect('reads one class alone', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const run = yield* queuedRun(task)
        const engine = yield* readThread(app, task)
        const first = yield* comment(task, 'first')
        // A stream event by hand, at a position that leaves a gap.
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
        yield* owner.query(
          'update tasks set next_position = 11 where id = $1',
          [task],
        )
        const last = yield* comment(task, 'last')
        const process = yield* readThread(app, task, { class: 'process' })
        assert.deepStrictEqual(process, [...engine, first, last])
        const stream = yield* readThread(app, task, { class: 'stream' })
        assert.deepStrictEqual(
          stream.map((event) => event.cursor),
          [cursorOf(task, 10)],
        )
        assert.strictEqual(
          (yield* readThread(app, task, { after: first.cursor })).length,
          2,
        )
      }),
    ),
  )

  it.effect('gives an event without its position', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* comment(task, 'first')
        const event = (yield* readThread(app, task)).at(-1)
        assert.deepStrictEqual(Object.keys(event ?? {}).sort(), [
          'actor',
          'at',
          'class',
          'cursor',
          'hash',
          'hash_v',
          'payload',
          'payload_hash',
          'prev_hash',
          'salt',
          'task',
          'trust',
          'type',
          'v',
        ])
      }),
    ),
  )

  it.effect('refuses a cursor of another task and a made-up cursor', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const other = yield* createTask(newTask(project))
        yield* comment(task, 'first')
        const elsewhere = yield* comment(other.id, 'elsewhere')
        for (const after of [elsewhere.cursor, 'e1.00000000', 'first']) {
          const error = yield* Effect.flip(readThread(app, task, { after }))
          assert.instanceOf(error, CursorError)
          assert.strictEqual(error._tag, 'CursorError')
        }
      }),
    ),
  )

  it.effect('fails with NotFoundError for a task that is not there', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const unknown = yield* newId('tsk', DateTime.makeUnsafe(0))
        const error = yield* Effect.flip(readThread(app, unknown))
        assert.instanceOf(error, NotFoundError)
      }),
    ),
  )
})
