import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { DatabaseError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { comment, withStore } from '../helpers/store.ts'

describe('the role of the control plane on events', () => {
  it.effect('can read and insert them', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const before = yield* readThread(app, task)
        const event = yield* comment(task, 'Looks good.')
        assert.deepStrictEqual(
          yield* app.query(
            'select cursor from events where task = $1 order by position',
            [task],
          ),
          [...before, event].map(({ cursor }) => ({ cursor })),
        )
      }),
    ),
  )

  it.effect.each([
    ['update', `update events set payload = '{"text":"changed"}'`],
    ['delete', 'delete from events'],
    ['truncate', 'truncate events'],
  ] as const)('cannot %s them', ([, statement]) =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const before = yield* readThread(app, task)
        yield* comment(task, 'Looks good.')
        const error = yield* Effect.flip(app.query(statement))
        assert.instanceOf(error, DatabaseError)
        // 42501 is insufficient_privilege.
        assert.strictEqual(error.code, '42501')
        assert.deepStrictEqual(
          yield* owner.query('select payload from events order by position'),
          [
            ...before.map(({ payload }) => ({ payload })),
            { payload: { text: 'Looks good.' } },
          ],
        )
      }),
    ),
  )
})
