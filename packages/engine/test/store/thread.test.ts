import { assert, describe, it } from '@effect/vitest'
import { Cause, DateTime, Effect, Exit } from 'effect'
import { CursorError, cursorOf } from '../../src/store/cursor.ts'
import { newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { alice, comment, ids, insertTask, withStore } from '../helpers/store.ts'

describe('reading a thread', () => {
  it.effect('reads after a cursor, oldest first', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const first = yield* comment('first')
        const second = yield* comment('second')
        const third = yield* comment('third')
        assert.deepStrictEqual(yield* readThread(app, ids.task), [
          first,
          second,
          third,
        ])
        assert.deepStrictEqual(
          yield* readThread(app, ids.task, { after: first.cursor }),
          [second, third],
        )
        assert.deepStrictEqual(
          yield* readThread(app, ids.task, { after: third.cursor }),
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
          yield* withTask(ids.task, ({ append }) =>
            Effect.forEach(
              Array.from({ length: 501 }, (_, index) => `${index}`),
              (text) =>
                append({
                  type: 'comment.added',
                  payload: { text },
                  actor: alice,
                }),
            ),
          )
          const page = yield* readThread(app, ids.task)
          assert.strictEqual(page.length, 500)
          const last = page[499]
          const next = yield* readThread(app, ids.task, { after: last?.cursor })
          assert.deepStrictEqual(
            next.map((event) => event.payload),
            [{ text: '500' }],
          )
          assert.strictEqual(next[0]?.prev_hash, last?.hash)
        }),
      ),
  )

  it.effect('reads a page of the size that the caller gives', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const first = yield* comment('first')
        const second = yield* comment('second')
        yield* comment('third')
        assert.deepStrictEqual(yield* readThread(app, ids.task, { limit: 2 }), [
          first,
          second,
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
          yield* comment('first')
          const exit = yield* Effect.exit(readThread(app, ids.task, { limit }))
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
        const first = yield* comment('first')
        yield* comment('second')
        assert.deepStrictEqual(yield* readThread(app, ids.task, { limit: 1 }), [
          first,
        ])
        const page = yield* readThread(app, ids.task, { limit: 500 })
        assert.strictEqual(page.length, 2)
      }),
    ),
  )

  it.effect('reads one class alone', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const first = yield* comment('first')
        // A stream event by hand, at a position that leaves a gap.
        yield* owner.query(
          `insert into events
             (task, position, cursor, class, type, v, actor, trust, run,
              attempt, payload, salt, payload_hash, prev_hash, hash_v, hash, at)
           values ($1, 10, $2, 'stream', 'agent.message', 1,
                   '{"kind":"agent","id":"planner"}', 'agent', $3, 1,
                   '{"text":"x"}', $4, $5, $5, 1, $5, $6)`,
          [
            ids.task,
            cursorOf(ids.task, 10),
            ids.run,
            '0'.repeat(32),
            'a'.repeat(64),
            new Date(0),
          ],
        )
        yield* owner.query(
          'update tasks set next_position = 11 where id = $1',
          [ids.task],
        )
        const last = yield* comment('last')
        const process = yield* readThread(app, ids.task, { class: 'process' })
        assert.deepStrictEqual(process, [first, last])
        const stream = yield* readThread(app, ids.task, { class: 'stream' })
        assert.deepStrictEqual(
          stream.map((event) => event.cursor),
          [cursorOf(ids.task, 10)],
        )
        assert.strictEqual(
          (yield* readThread(app, ids.task, { after: first.cursor })).length,
          2,
        )
      }),
    ),
  )

  it.effect('gives an event without its position', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        yield* comment('first')
        const [event] = yield* readThread(app, ids.task)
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
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const other = yield* newId('tsk', DateTime.makeUnsafe(0))
        yield* insertTask(owner, { id: other, number: 2 })
        yield* comment('first')
        const elsewhere = yield* comment('elsewhere', other)
        for (const after of [elsewhere.cursor, 'e1.00000000', 'first']) {
          const error = yield* Effect.flip(readThread(app, ids.task, { after }))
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
