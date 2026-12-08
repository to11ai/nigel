import { assert, describe, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { graphOf, startNamed } from '../../src/engine/graph.ts'
import { loadDefinition } from '../../src/store/snapshots.ts'
import { applyFiles, applyFixture, fixtureFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'

describe('the graph of a snapshot', () => {
  it.effect(
    'names planning a start, and not build, plan or a name that no stage has',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project } = yield* applyFixture()
          const graph = graphOf(yield* loadDefinition(app, project, 1))
          const planning = startNamed(graph, 'planning')
          assert.isTrue(Result.isSuccess(planning))
          assert.strictEqual(Result.getOrThrow(planning).name, 'planning')
          for (const name of ['build', 'plan', 'merge']) {
            const refused = startNamed(graph, name)
            assert.deepStrictEqual(Result.isFailure(refused), true)
            assert.deepStrictEqual(
              Result.flip(refused).pipe(Result.getOrThrow),
              ['planning'],
            )
          }
        }),
      ),
  )

  it.effect(
    'keeps what the parser read, and a second apply leaves the graph of the first snapshot as it was',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const { project } = yield* applyFiles(files)
          // A second start at the top of the process, which needs nothing.
          const yaml = (files['project.yaml'] ?? '').replace(
            '    merged:\n',
            '    triage:\n      run: npm run triage\n      environment: docker-node\n    merged:\n',
          )
          yield* applyFiles({ ...files, 'project.yaml': yaml })
          const first = yield* loadDefinition(app, project, 1)
          const again = yield* loadDefinition(app, project, 1)
          assert.strictEqual(again.read, first.read)
          const second = yield* loadDefinition(app, project, 2)
          assert.deepStrictEqual(
            Result.flip(startNamed(graphOf(first), 'nope')).pipe(
              Result.getOrThrow,
            ),
            ['planning'],
          )
          assert.deepStrictEqual(
            Result.flip(startNamed(graphOf(second), 'nope')).pipe(
              Result.getOrThrow,
            ),
            ['planning', 'triage'],
          )
          assert.isUndefined(graphOf(first).stage('triage'))
        }),
      ),
  )
})
