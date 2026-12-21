import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { Database } from '../../src/store/database.ts'
import { withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { defectOf, withStore } from '../helpers/store.ts'
import { guarded, monitor } from './monitor.ts'

it.effect('a task lock refuses plug-in work only in the flow holding it', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const { db } = yield* monitor(app)
      const provider = guarded(yield* fakeSandboxProvider({ name: 'local' }))
      const sandbox = yield* provider.create({ id: 'first' })
      const exists = sandbox.exists('file')
      const locked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const worker = yield* Effect.forkChild(
        withTask(task, () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(locked, undefined)
            yield* Deferred.await(release)
            assert.equal(
              yield* defectOf(exists),
              `exists under lock of ${task}`,
            )
            assert.throws(
              () => provider.create({ id: 'forbidden' }),
              `create under lock of ${task}`,
            )
          }),
        ).pipe(Effect.provideService(Database, db)),
      )
      yield* Deferred.await(locked)
      yield* provider.create({ id: 'second' })
      assert.isFalse(yield* exists)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(worker)
    }),
  ),
)
