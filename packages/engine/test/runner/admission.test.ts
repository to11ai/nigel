import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { inProcess } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { Admission } from '../../src/runs/admission.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { Database } from '../../src/store/database.ts'
import { claimOf, createProjectAndTask, queuedRun } from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { withStore } from '../helpers/store.ts'

it.effect.each(['before commit', 'after commit', 'after reclaim'] as const)(
  'a delayed claim reply %s cannot start the lost attempt',
  (when) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* inProcess
        const selected = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const dispatched = yield* Deferred.make<'started' | 'refused'>()
        const { stop } = yield* runWithFakes([], {
          overrides: {
            claim: (input) =>
              Effect.tap(api.claim(input), () =>
                Effect.andThen(
                  Deferred.succeed(selected, undefined),
                  Deferred.await(reply),
                ),
              ),
            confirm: (input) =>
              Effect.andThen(
                Deferred.succeed(dispatched, 'refused'),
                api.confirm(input),
              ),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.andThen(
                Deferred.succeed(dispatched, 'started'),
                fake.create(spec),
              ),
          }),
        })
        yield* Deferred.await(selected)
        const writing = yield* Deferred.make<void>()
        const commit = yield* Deferred.make<void>()
        const loss = yield* Effect.forkChild(
          runnerGone('runner-1').pipe(
            Effect.provideService(Database, {
              ...app,
              transaction: (body) =>
                app.transaction((tx) =>
                  Effect.tap(body(tx), () =>
                    Effect.andThen(
                      Deferred.succeed(writing, undefined),
                      Deferred.await(commit),
                    ),
                  ),
                ),
            }),
          ),
        )
        yield* Deferred.await(writing)
        if (when !== 'before commit') {
          yield* Deferred.succeed(commit, undefined)
          yield* Fiber.join(loss)
          if (when === 'after reclaim')
            assert.strictEqual((yield* claimOf(task)).attempt, 2)
        }
        yield* Deferred.succeed(reply, undefined)
        const result = yield* Deferred.await(dispatched)
        yield* Deferred.succeed(commit, undefined)
        yield* Fiber.join(loss)
        yield* stop
        assert.strictEqual(result, 'refused')
      }),
    ),
)

it.effect(
  'loss while spawn is unanswered retains the winner and refuses the next command',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const run = yield* queuedRun(task)
        const { starting } = yield* Admission
        const started = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        const api = yield* inProcess
        const { stop, sandboxes } = yield* runWithFakes([], {
          overrides: {
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                Deferred.succeed(confirmed, undefined),
              ),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: Effect.fnUntraced(function* (command, options) {
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(resume)
                  return yield* sandbox.spawn(command, options)
                }),
              })),
          }),
        })
        yield* Deferred.await(started)
        yield* runnerGone('runner-1')
        assert.deepStrictEqual(yield* starting, [
          { run, attempt: 1, kind: 'spawn' },
        ])
        assert.deepInclude((yield* outstandingExecutions)[0], {
          task,
          attempt: 1,
          held: false,
          terminationPending: true,
        })
        yield* Deferred.succeed(resume, undefined)
        yield* Deferred.await(confirmed)
        yield* stop
        assert.deepStrictEqual(yield* starting, [])
        assert.lengthOf(sandboxes[0]?.commands ?? [], 1)
      }),
    ),
)

it.effect(
  'loss while opening tools refuses the harness before its first heartbeat',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* createProjectAndTask
        const api = yield* inProcess
        const confirmed = yield* Deferred.make<void>()
        const loss =
          yield* Effect.context<
            Effect.Services<ReturnType<typeof runnerGone>>
          >()
        const { stop, sessions } = yield* runWithFakes([], {
          server: {
            open: (call) =>
              Effect.andThen(
                Effect.orDie(
                  Effect.provideContext(runnerGone('runner-1'), loss),
                ),
                ToolServer.inProcess.open(call),
              ),
          },
          overrides: {
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                Deferred.succeed(confirmed, undefined),
              ),
          },
        })
        yield* Deferred.await(confirmed)
        yield* stop
        assert.lengthOf(sessions, 0)
      }),
    ),
)
