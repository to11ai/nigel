import { mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'
import { vi } from 'vitest'
import { readMigrations } from '../../src/store/migrate.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { comment, defectOf, withStore } from '../helpers/store.ts'
import {
  loadThread,
  storedThreads,
  storeMissing,
  storeThread,
} from '../helpers/stored.ts'

it.effect(
  'capture needs opt-in, never overwrites and round-trips every table',
  () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'threads-'))),
          (d) => Effect.promise(() => d.remove()),
        )
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.unstubAllEnvs()
          }),
        )
        const { task } = yield* createProjectAndTask
        const capture = () => storeMissing(owner, 'test', 'one', dir.path)
        vi.stubEnv('NIGEL_STORE_THREADS', '0')
        yield* capture()
        assert.deepStrictEqual(
          yield* Effect.promise(() => readdir(dir.path)),
          [],
        )
        vi.stubEnv('NIGEL_STORE_THREADS', '1')
        yield* capture()
        const [saved] = yield* Effect.promise(() => storedThreads(dir.path))
        assert.isDefined(saved)
        assert.deepStrictEqual(
          saved.migrations,
          (yield* readMigrations).map((m) => m.name),
        )
        const tables = yield* owner.query(
          `select tablename from pg_tables where schemaname = 'public' and tablename <> 'migrations' order by tablename`,
        )
        assert.deepStrictEqual(
          saved.tables.map((t) => t.name).sort(),
          tables.map((t) => t.tablename),
        )
        yield* comment(task, 'after capture')
        yield* capture()
        const overwrite = yield* Effect.exit(
          storeThread(owner, 'test', 'one', dir.path),
        )
        assert(Exit.isFailure(overwrite))
        assert.propertyVal(Cause.squash(overwrite.cause), 'code', 'EEXIST')
        const loaded = yield* loadThread(saved)
        assert.deepStrictEqual(loaded.tasks, [task])
        yield* storeThread(loaded.owner, 'test', 'two', dir.path)
        assert.deepStrictEqual(
          yield* Effect.promise(() => storedThreads(dir.path)),
          [saved, { ...saved, name: 'two' }],
        )
        assert.match(
          yield* defectOf(loadThread({ ...saved, migrations: [] })),
          /test\/one.*migrations.*NIGEL_STORE_THREADS=1/,
        )
        assert.match(
          yield* defectOf(
            loadThread({
              ...saved,
              tables: [...saved.tables, { name: 'migrations', rows: [] }],
            }),
          ),
          /tables/,
        )
      }),
    ),
)
