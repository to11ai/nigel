import { assert, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'
import { withStore } from '../helpers/store.ts'
import { monitor } from './monitor.ts'

it.effect('only a durable write loses its reply and fences later work', () =>
  withStore(({ app, owner }) =>
    Effect.gen(function* () {
      const { db, points } = yield* monitor(app, 1)
      const write = db.transaction((tx) =>
        tx.query('update lease_check set checked_at = $1', [new Date(0)]),
      )
      yield* db.transaction((tx) => tx.query('select 1'))
      yield* Effect.flip(
        db.transaction((tx) =>
          tx
            .query('update lease_check set checked_at = $1', [new Date(1)])
            .pipe(Effect.andThen(Effect.fail('rollback'))),
        ),
      )
      assert.isEmpty(points)
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(write)))
      assert.lengthOf(points, 1)
      assert.deepStrictEqual(
        yield* owner.query('select checked_at from lease_check'),
        [{ checked_at: new Date(0) }],
      )
      assert.isTrue(
        Exit.hasInterrupts(yield* Effect.exit(db.query('select 1'))),
      )
    }),
  ),
)
