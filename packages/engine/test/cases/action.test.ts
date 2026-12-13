import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { startCase } from '../../src/cases/agent.ts'
import { applyProcess } from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { withStore } from '../helpers/store.ts'

const process = `process:
  start: build
  stages:
    build:
      loop:
        max: 2
        stages:
          check:
            run: npm ci
            environment: docker-node
            env: { NIGEL_RESULT_FILE: ignored }
            repeatable: true
            result:
              type: object
              required: [count]
              properties:
                count: { type: integer }
`

const example = {
  name: 'retry',
  task: { title: 'Check the build', body: '', labels: [] },
  gates: {},
  stages: { check: [{ exit_code: 7 }, { exit_code: 0, result: { count: 3 } }] },
  expect: { state: 'finished', path: ['build', 'check', 'check'] },
} as const

it.effect.each([
  {
    check: ['command_killed'],
    path: ['build', 'check'],
    stage: 'check',
    reason: 'run_failed:command_killed',
    problems: [],
  },
  {
    check: [{ exit_code: 1 }, 'timeout'],
    path: example.expect.path,
    stage: 'check',
    reason: 'run_failed:timeout',
    problems: [{ kind: 'reason' }],
  },
  {
    check: [{ exit_code: 1 }, { exit_code: 7 }],
    path: example.expect.path,
    stage: 'build',
    reason: 'not_passed',
    problems: [{ kind: 'stage' }, { kind: 'reason' }],
  },
] as const)('$stage owns $reason', ({ check, path, stage, reason, problems }) =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(process)
      const expect = {
        path,
        state: 'needs_decision',
        stage: 'check',
        reason: 'run_failed:command_killed',
      } as const
      const run = yield* startCase(project, {
        ...example,
        stages: { check },
        expect,
      })
      yield* runWithFakes(run.script, {
        answer: (_, command) => run.answer(command),
        overrides: run.form,
      })
      yield* untilTask(run.id, (t) => t.state === 'needs_decision')
      assert.deepStrictEqual(yield* run.observe(), {
        expected: expect,
        actual: { state: 'needs_decision', path, stage, reason },
        problems: [...problems],
      })
    }),
  ),
)

it.effect(
  'only actions take inputs, replaying a negative verdict before the next round',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const run = yield* startCase(project, example)
        let first: unknown
        const runner = yield* runWithFakes(run.script, {
          answer: (_, command) => {
            const answer = run.answer(command)
            if (!answer.end) return answer
            first = answer.end
            return { ...answer, takes: '1 minute' }
          },
        })
        yield* untilTask(run.id, () => first !== undefined)
        const stopping = yield* Effect.forkChild(runner.stop, {
          startImmediately: true,
        })
        yield* TestClock.adjust(16000)
        yield* Fiber.join(stopping)
        const replay = yield* runWithFakes(run.script, {
          answer: (_, command) => run.answer(command),
        })
        const task = yield* untilTask(run.id, (t) => t.state === 'finished')
        assert.deepStrictEqual(first, { kind: 'exited', code: 7 })
        assert.isEmpty([...runner.sessions, ...replay.sessions])
        assert.deepStrictEqual(
          Object.values(task.runs).map(({ attempt, state, result }) => [
            attempt,
            state,
            result,
          ]),
          [
            [2, 'succeeded', { ok: false, exit_code: 7 }],
            [1, 'succeeded', { ok: true, exit_code: 0, count: 3 }],
          ],
        )
        assert.deepStrictEqual((yield* run.observe())?.problems, [])
      }),
    ),
)

it.effect('a missing action stops the run and names the unscripted entry', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(process)
      const run = yield* startCase(project, {
        ...example,
        stages: { check: [{ exit_code: 1 }] },
      })
      yield* runWithFakes(run.script, {
        answer: (_, command) => run.answer(command),
      })
      yield* untilTask(run.id, (t) => t.state === 'needs_decision')
      assert.deepStrictEqual((yield* run.observe())?.problems, [
        { kind: 'state' },
        { kind: 'missing', stage: 'check', entry: 2 },
      ])
    }),
  ),
)
