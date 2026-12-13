import { resolve } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { newTask, readOpenGate, reject } from '../helpers/engine.ts'
import { claim, report, submit } from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const root = resolve(import.meta.dirname, '../../../..')
const base = 'abcdef0123456789abcdef0123456789abcdef01'
const factory = readDefinitionDir(resolve(root, '.nigel'), { root }).pipe(
  Effect.flatMap((files) => applyFiles(files)),
)

it.effect(
  'a small bug still needs a reproduction and security assessment',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* factory
        yield* createTask(
          newTask(project, { title: 'Fix the default timeout' }),
        )
        const attempt = yield* claim({ providers: ['local'] })
        assert.isDefined(attempt)
        const bug = { kind: 'bug', small: true, base }
        const reproduction =
          'With no timeout set, the timer fires after 5s instead of 10s.'
        for (const incomplete of [
          { ...bug, security: false },
          { ...bug, reproduction },
        ]) {
          assert.deepInclude(yield* submit(attempt, incomplete), {
            ok: false,
            fault: 'result_invalid',
          })
        }
        assert.isTrue(
          (yield* submit(attempt, { ...bug, reproduction, security: false }))
            .ok,
        )
        yield* report(attempt, { state: 'succeeded' })
      }),
    ),
)

const handIn = Effect.fnUntraced(function* (stage: string, result: unknown) {
  const attempt = yield* claim({ providers: ['local'] })
  assert.isDefined(attempt)
  assert.strictEqual(attempt.stage, stage)
  if (stage === 'plan' || stage === 'plan_review') {
    assert.strictEqual(
      attempt.spec.variables.find(({ name }) => name === 'BASE_COMMIT')?.value,
      base,
    )
  }
  assert.isTrue((yield* submit(attempt, result)).ok)
  yield* report(attempt, { state: 'succeeded' })
})

it.effect('only the current reviewed plan can be approved', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* factory
      const { id: task } = yield* createTask(newTask(project))
      yield* handIn('triage', {
        kind: 'change',
        small: false,
        security: false,
        base,
      })
      const plan = {
        steps: ['Add GET /health'],
        files: ['routes.ts'],
        tests: ['Expect 200'],
        risks: ['Conflicting route'],
      }
      const gate = 'plan_approval'
      yield* handIn('plan', plan)
      yield* handIn('plan_review', { findings: [] })
      const first = yield* readOpenGate(task, gate)
      assert.deepStrictEqual(first.subject, plan)
      yield* reject(task, gate, 'Check the body too.')
      const revised = { ...plan, tests: ['Expect 200 and an empty body'] }
      yield* handIn('plan', revised)
      yield* handIn('plan_review', { findings: [] })
      const current = yield* readOpenGate(task, gate)
      assert.deepStrictEqual(current.subject, revised)
      assert.deepStrictEqual(
        yield* decideGate({
          task,
          gate,
          decision: 'approved',
          digest: first.digest,
          writer: 'person',
          actor: alice,
          board: 'api',
          shown: 'client',
        }),
        { refused: 'digest_mismatch' },
      )
      assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
    }),
  ),
)
