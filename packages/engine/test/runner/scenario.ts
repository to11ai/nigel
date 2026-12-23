import { assert } from '@effect/vitest'
import { Effect, Queue, Scope } from 'effect'
import { runWithFakes as start } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'

export const runWithFakes = Effect.fnUntraced(function* (
  ...[steps, options]: Parameters<typeof start>
) {
  const turns = yield* Queue.unbounded<number>()
  const workers = yield* Scope.fork(yield* Effect.scope)
  const runner = yield* Scope.provide(workers)(
    start((turn, ...rest) => {
      Queue.offerUnsafe(turns, turn)
      return typeof steps === 'function' ? steps(turn, ...rest) : steps
    }, options),
  )
  // Why close first: join the runner and its children before checking the
  // fakes, even when the case fails mid-attempt.
  yield* Effect.addFinalizer((exit) =>
    Effect.andThen(
      Scope.close(workers, exit),
      Effect.sync(() => {
        for (const session of runner.sessions)
          assert.isTrue(session.ended, 'session closed')
        for (const sandbox of runner.sandboxes)
          assert.isTrue(sandbox.ended, 'sandbox closed')
      }),
    ),
  )
  return {
    ...runner,
    turn: (expected: number) =>
      awaiting(
        `turn ${expected}`,
        Effect.map(Queue.take(turns), (actual) =>
          assert.strictEqual(actual, expected),
        ),
      ),
  }
})
