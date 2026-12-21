import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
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
      const folder = yield* sandbox.prepareTaskFiles
      const write = folder.writeTaskFile('input', Stream.empty, 0)
      const process = yield* sandbox.spawn(['echo'], { env: {} })
      const input = Stream.run(Stream.empty, process.stdin)
      const output = Stream.runDrain(process.stdout)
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
            assert.equal(
              yield* defectOf(write),
              `writeTaskFile under lock of ${task}`,
            )
            assert.equal(yield* defectOf(input), `stdin under lock of ${task}`)
            assert.equal(
              yield* defectOf(output),
              `stdout under lock of ${task}`,
            )
            assert.equal(
              yield* defectOf(process.end),
              `end under lock of ${task}`,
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
      yield* write
      yield* input
      yield* output
      assert.deepStrictEqual(yield* process.end, { kind: 'exited', code: 0 })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(worker)
    }),
  ),
)
