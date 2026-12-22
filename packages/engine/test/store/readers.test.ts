import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { foldEvents } from '../../src/engine/fold.ts'
import { eventTypes } from '../../src/store/event-types.ts'
import {
  newest,
  type Reader,
  readable,
  readers,
  UnreadableEventError,
} from '../../src/store/readers.ts'
import { readThread } from '../../src/store/thread.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { comment, withStore } from '../helpers/store.ts'

it('reads every event of 0.1 at version 1 without a conversion', () => {
  assert.deepStrictEqual(readers, {})
  assert.deepStrictEqual(
    readable(),
    Object.keys(eventTypes).map((type) => ({ type, v: 1 })),
  )
})

it.effect('only a continuous chain reaches the current version, in order', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const event = yield* comment(task, 'hello')
      const types = { 'comment.added': { v: 3 }, 'run.queued': { v: 1 } }
      const first: Reader = ({ text }) => ({ body: text })
      const second: Reader = ({ body }) => ({ message: body })
      const table = { 'comment.added.v1': first, 'comment.added.v2': second }
      const current = [
        { type: 'comment.added', v: 3 },
        { type: 'run.queued', v: 1 },
      ]
      const earlier = { type: 'comment.added', v: 2 }
      assert.deepStrictEqual(readable(types, table), [
        { type: 'comment.added', v: 1 },
        earlier,
        ...current,
      ])
      const stored = structuredClone(event)
      assert.deepStrictEqual(newest(event, types, table), {
        ...stored,
        v: 3,
        payload: { message: 'hello' },
      })
      assert.deepStrictEqual(event, stored)
      const gap = { 'comment.added.v1': first }
      assert.deepStrictEqual(readable(types, gap), current)
      assert.deepStrictEqual(readable(types, { 'comment.added.v2': second }), [
        earlier,
        ...current,
      ])
      assert.throws(
        () => newest(event, types, gap),
        UnreadableEventError,
        /comment\.added.*1/,
      )
      expect(() => newest(event, types, gap)).toThrow(
        expect.objectContaining({
          _tag: 'UnreadableEventError',
          type: 'comment.added',
          v: 1,
        }),
      )
    }),
  ),
)

it.effect(
  'the fold refuses unknown types and versions even after readable events',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const last = yield* comment(task, 'last')
        const events = yield* readThread(app, task)
        for (const event of events) assert.strictEqual(newest(event), event)
        for (const change of [
          { type: 'later.type' },
          { type: 'constructor' },
          { v: 2 },
        ]) {
          const changed = { ...last, ...change }
          assert.throws(() => newest(changed), UnreadableEventError)
          assert.throws(
            () => foldEvents([...events, changed]),
            UnreadableEventError,
          )
        }
      }),
    ),
)
