import { hash } from 'node:crypto'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { startCase } from '../../src/cases/agent.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { applyProcess, eventsOf } from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { runPrompted } from '../helpers/mcp.ts'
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

const producer = `${process}            artifacts: [{ file: out/report.txt }]\n`

for (const kind of ['agent', 'action'])
  it.effect(`conflicting ${kind} outputs reach ordinary file collection`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: write
  stages:
    write:
      ${kind === 'agent' ? 'agent: planner\n      prompt: Write.' : 'run: write\n      environment: docker-node'}
      artifacts: [{ file: out }, { file: out/report.txt }]
`)
        const run = yield* startCase(project, {
          ...example,
          stages: { write: [kind === 'agent' ? {} : { exit_code: 0 }] },
          outputs: {
            write: [
              kind === 'agent'
                ? [
                    ['out', 'one'],
                    ['out/report.txt', 'two'],
                  ]
                : [
                    ['out/report.txt', 'two'],
                    ['out', 'one'],
                  ],
            ],
          },
          expect: {
            state: 'needs_decision',
            path: ['write'],
            stage: 'write',
            reason: 'file_fault',
          },
        })
        const start = kind === 'agent' ? runPrompted : runWithFakes
        yield* start(run.script, {
          answer: (_, command) => run.answer(command),
        })
        yield* awaitTask(
          run.id,
          (t) => t.state === 'needs_decision' || t.state === 'finished',
        )
        const events = yield* eventsOf(run.id)
        assert.isFalse(events.some((e) => e.type === 'artifact.added'))
        assert.deepInclude(
          events.find((e) => e.type === 'task.needs_decision')?.payload,
          {
            reason: 'file_fault',
            files: [
              {
                fault: 'not_regular',
                paths: [kind === 'agent' ? 'out/report.txt' : 'out'],
              },
            ],
          },
        )
      }),
    ),
  )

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
      const { claimStage } = yield* runWithFakes(run.script, {
        answer: (_, command) => run.answer(command),
        overrides: run.form,
      })
      if (check.length === 2) yield* claimStage(run.id, 'check', 2)
      yield* awaitTask(run.id, (t) => t.state === 'needs_decision')
      assert.deepStrictEqual(yield* run.observe(), {
        expected: expect,
        actual: { state: 'needs_decision', path, stage, reason },
        problems: [...problems],
      })
    }),
  ),
)

it.effect(
  'an empty output map leaves the required file missing for collection',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(producer)
        const run = yield* startCase(project, {
          ...example,
          stages: { check: [{ exit_code: 0, result: { count: 3 } }] },
          outputs: { check: [[]] },
          expect: {
            state: 'needs_decision',
            path: ['build', 'check'],
            stage: 'check',
            reason: 'file_fault',
          },
        })
        yield* runWithFakes(run.script, {
          answer: (_, command) => run.answer(command),
        })
        yield* awaitTask(
          run.id,
          (t) => t.state === 'needs_decision' || t.state === 'finished',
        )
        const events = yield* eventsOf(run.id)
        assert.isFalse(events.some((e) => e.type === 'artifact.added'))
        assert.deepInclude(
          events.find((e) => e.type === 'task.needs_decision')?.payload,
          { files: [{ fault: 'missing', paths: ['out/report.txt'] }] },
        )
        assert.deepStrictEqual((yield* run.observe())?.problems, [])
      }),
    ),
)

it.effect(
  'only actions take inputs, replaying a negative verdict and replacing its file next round',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(producer)
        const blobs = memoryBlobs()
        const run = yield* startCase(project, {
          ...example,
          outputs: {
            check: [
              [['out/report.txt', 'échec']],
              [['out/report.txt', 'passed']],
            ],
          },
        })
        const scripted = yield* Deferred.make<ReturnType<typeof run.answer>>()
        const closed = yield* Deferred.make<void>()
        const runner = yield* runWithFakes(run.script, {
          blobs,
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: Effect.fnUntraced(function* (command, options) {
                  const child = yield* sandbox.spawn(command, options)
                  // Why: setup also runs npm ci, but only the action takes a script entry.
                  if (Deferred.isDoneUnsafe(scripted))
                    yield* Effect.addFinalizer(() =>
                      Deferred.succeed(closed, undefined),
                    )
                  return child
                }),
              })),
          }),
          answer: (_, command) => {
            const answer = run.answer(command)
            if (!answer.end) return answer
            Deferred.doneUnsafe(scripted, Effect.succeed(answer))
            return { ...answer, takes: '1 minute' }
          },
        })
        const first = yield* Deferred.await(scripted)
        const stopping = yield* Effect.forkChild(runner.stop, {
          startImmediately: true,
        })
        yield* TestClock.adjust(14999)
        assert.isFalse(yield* Deferred.isDone(closed))
        yield* TestClock.adjust(1)
        assert.isTrue(yield* Deferred.isDone(closed))
        yield* Fiber.join(stopping)
        const replay = yield* runWithFakes(run.script, {
          blobs,
          answer: (_, command) => run.answer(command),
        })
        yield* replay.claimStage(run.id, 'check', 2)
        const task = yield* awaitTask(
          run.id,
          (t) => t.state === 'finished' || t.state === 'needs_decision',
        )
        const versions = (yield* eventsOf(run.id)).filter(
          (e) => e.type === 'artifact.added',
        )
        assert.lengthOf(versions, 2)
        for (const [index, text] of ['échec', 'passed'].entries()) {
          const digest = hash('sha256', text)
          assert.deepInclude(versions[index]?.payload, {
            path: 'out/report.txt',
            digest,
          })
          assert.isDefined(yield* blobs.read(run.id, digest))
        }
        assert.deepStrictEqual(first, {
          end: { kind: 'exited', code: 7 },
          output: [['out/report.txt', 'échec']],
        })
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
      const { claimStage } = yield* runWithFakes(run.script, {
        answer: (_, command) => run.answer(command),
      })
      yield* claimStage(run.id, 'check', 2)
      yield* awaitTask(run.id, (t) => t.state === 'needs_decision')
      assert.deepStrictEqual((yield* run.observe())?.problems, [
        { kind: 'state' },
        { kind: 'missing', stage: 'check', entry: 2 },
      ])
    }),
  ),
)
