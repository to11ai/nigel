import { assert } from '@effect/vitest'
import { Deferred, Effect, Queue, Scope, Stream } from 'effect'
import type { HarnessAdapter } from '../../src/harness/types.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { awaitTask, runWithFakes as start } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'

export const waitingQuestion = Effect.fnUntraced(function* (
  id: string,
  run: string,
) {
  const idle = yield* Deferred.make<void>()
  const adapter = (fake: HarnessAdapter): HarnessAdapter => ({
    ...fake,
    start: (spec) =>
      Effect.map(fake.start(spec), (session) => ({
        ...session,
        // Why the next pull: ask commits before the runner handles turn_end
        // and makes the idle place available to another claim.
        events: Stream.flatMap(session.events, (event) => {
          const emit = Stream.succeed(event)
          return event.type === 'turn_end'
            ? Stream.onEnd(emit, Deferred.succeed(idle, undefined))
            : emit
        }),
      })),
  })
  const waiting = Effect.andThen(
    awaitTask(
      id,
      (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'waiting',
    ),
    awaiting(`idle after question ${run}:1`, Deferred.await(idle)),
  )
  return { adapter, waiting }
})

export const runWithFakes = Effect.fnUntraced(function* (
  ...[steps, options]: Parameters<typeof start>
) {
  const turns = yield* Queue.unbounded<number>()
  const replies = yield* Queue.unbounded<{ name: string; ok: boolean }>()
  // Why observe the harness end: after the database commits, the runner
  // still has to process the reply before the fake can play its next step.
  const server = ToolServer.of({
    open: (call) =>
      ToolServer.inProcess.open((name, args) =>
        Effect.map(call(name, args), (reply) => {
          Queue.offerUnsafe(replies, { name, ok: reply.ok })
          return reply
        }),
      ),
  })
  const replied = (name: string, ok = true) =>
    awaiting(
      `${name} reply`,
      Effect.map(Queue.take(replies), (reply) =>
        assert.deepStrictEqual(reply, { name, ok }),
      ),
    )
  const workers = yield* Scope.fork(yield* Effect.scope)
  const runner = yield* Scope.provide(workers)(
    start(
      (turn, ...rest) => {
        Queue.offerUnsafe(turns, turn)
        return typeof steps === 'function' ? steps(turn, ...rest) : steps
      },
      { server, ...options },
    ),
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
    replied,
    submitted: (id: string, run: string) =>
      Effect.andThen(
        replied('submit_result'),
        awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && !!t.runs[run]?.result,
        ),
      ),
    turn: (expected: number) =>
      awaiting(
        `turn ${expected}`,
        Effect.map(Queue.take(turns), (actual) =>
          assert.strictEqual(actual, expected),
        ),
      ),
  }
})
