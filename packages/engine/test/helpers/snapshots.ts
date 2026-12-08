import { DateTime, Effect } from 'effect'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import { newId } from '../../src/store/ids.ts'
import {
  type ApplyOptions,
  applyDefinition,
  loadDefinition,
} from '../../src/store/snapshots.ts'
import { withTask } from '../../src/store/with-task.ts'
import type { TestDatabaseService } from './database.ts'
import { fixture } from './fixtures.ts'
import { alice, insertTask } from './store.ts'

/** The files of the fixture `issue-to-pr`, whose project is `issue-to-pr`. */
export const fixtureFiles: Effect.Effect<Record<string, string>> =
  Effect.promise(() => fixture('issue-to-pr'))

/** The files with another `name` in `project.yaml`. */
export const named = (files: DefinitionFiles, name: string) => ({
  ...files,
  'project.yaml': (files['project.yaml'] ?? '').replace(
    /^name: .*$/mu,
    `name: ${name}`,
  ),
})

/** Applies the files as `alice`, and fails the test when they have an error. */
export const applyFiles = (files: DefinitionFiles, options?: ApplyOptions) =>
  applyDefinition(files, alice, options).pipe(
    Effect.flatMap((reply) =>
      reply.applied
        ? Effect.succeed(reply)
        : Effect.die(new Error(JSON.stringify(reply.problems))),
    ),
  )

/** Applies the fixture `issue-to-pr` as `alice`. */
export const applyFixture = (options?: ApplyOptions) =>
  Effect.flatMap(fixtureFiles, (files) => applyFiles(files, options))

/**
 * Inserts a task by hand into a project that an apply made, at version 1 of
 * its snapshot, and appends its `task.created` with the digest of that
 * snapshot. It stands in for creating a task, which comes with the process
 * engine.
 */
export const insertStartedTask = (
  database: TestDatabaseService,
  project: string,
  number = 1,
) =>
  Effect.gen(function* () {
    const snapshot = yield* loadDefinition(database.app, project, 1)
    const task = yield* newId('tsk', DateTime.makeUnsafe(0))
    yield* insertTask(database.owner, { id: task, project, number })
    const created = yield* withTask(task, ({ append }) =>
      append({
        type: 'task.created',
        payload: {
          title: 'Add a health check',
          body: '',
          labels: [],
          needs: [],
          number,
          definition: { version: 1, digest: snapshot.digest },
          start: 'planning',
        },
        actor: alice,
      }),
    )
    return { task, created }
  })
