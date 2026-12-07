import { Effect } from 'effect'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import {
  type ApplyOptions,
  applyDefinition,
} from '../../src/store/snapshots.ts'
import { fixture } from './fixtures.ts'
import { alice } from './store.ts'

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
