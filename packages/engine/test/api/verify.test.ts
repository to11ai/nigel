import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { listenForApi } from '../../src/api/server.ts'
import { threadHead } from '../../src/store/thread.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { withStore } from '../helpers/store.ts'

it.effect(
  'verifies a task by id or short form against an optional saved head',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const head = yield* threadHead(app, task)
        assert.isDefined(head)
        const port = yield* listenForApi('local-control', app)
        const { verify } = apiClient(port, 'local-control')
        assert.deepEqual(yield* verify(task), { fits: true, events: 3 })
        assert.deepEqual(yield* verify('issue-to-pr#1', head), {
          fits: true,
          events: 3,
        })
        assert.deepEqual(
          yield* verify(task, { ...head, hash: '0'.repeat(64) }),
          { fits: false, cursor: head.cursor, field: 'head' },
        )
        const reply = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/tasks/${task}/verify`, {
            method: 'POST',
            headers: {
              authorization: 'Bearer local-control',
              'content-type': 'application/json; charset="UTF-8"',
            },
            body: JSON.stringify({
              head: { cursor: head.cursor, hash: '\ud800' },
            }),
          }).then((r) => r.json()),
        )
        assert.deepEqual(reply, {
          fits: false,
          cursor: head.cursor,
          field: 'head',
        })
        for (const [id, cursor, status, code] of [
          [task, 'bad', 400, 'invalid_cursor'],
          ['missing', head.cursor, 404, 'not_found'],
          ['bad\0#1', head.cursor, 404, 'not_found'],
        ] as const) {
          const error = yield* Effect.flip(
            verify(id, { cursor, hash: head.hash }),
          )
          assert.equal(error._tag, 'ApiError')
          if (error._tag === 'ApiError') {
            assert.equal(error.status, status)
            assert.equal(error.error.code, code)
            if (status === 400) assert.equal(error.error.field, 'head')
          }
        }
      }),
    ),
)
