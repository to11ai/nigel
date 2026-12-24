import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vitest'
import { stageScript, startCase } from '../../src/cases/agent.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { Database } from '../../src/store/database.ts'
import * as thread from '../../src/store/thread.ts'
import {
  applyProcess,
  claimOf,
  eventsOf,
  queuedRun,
  readOpenGate,
  succeed,
  withProcess,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { runPrompted } from '../helpers/mcp.ts'
import { awaiting, firstPrompt } from '../helpers/receipts.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'

const process = `process:
  start: review
  stages:
    review:
      loop:
        max: 2
        stages:
          check:
            agent: planner
            prompt: Check the draft.
            result:
              type: object
              required: [ready]
              properties:
                ready: { type: boolean }
            passes: result.ready
    edit:
      agent: planner
      prompt: Edit the draft.
      when: "'edit' in task.labels"
`

const example = {
  name: 'revision',
  task: { title: 'Review the draft', body: '', labels: [] },
  stages: { check: [{ ready: false }, { ready: true }] },
  gates: {},
  expect: { state: 'finished', path: ['review', 'check', 'check'] },
} as const

it.effect('a scripted timeout ends the agent run without a verdict', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(process)
      const expect = {
        path: ['review', 'check'],
        state: 'needs_decision',
        stage: 'check',
        reason: 'run_failed:timeout',
      } as const
      const run = yield* startCase(project, {
        ...example,
        stages: { check: ['timeout'] },
        expect,
      })
      yield* runPrompted(run.script, { overrides: run.form })
      yield* awaitTask(run.id, (t) => t.state === 'needs_decision')
      assert.deepStrictEqual(yield* run.observe(), {
        expected: expect,
        actual: expect,
        problems: [],
      })
    }),
  ),
)

it.effect(
  'an agent writes its file separately from its verdict and leaves the next output unused',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process.replace(
            'agent: planner',
            'agent: planner\n            artifacts: [{ file: draft.md }]',
          ),
        )
        const run = yield* startCase(project, {
          ...example,
          stages: { check: [{ ready: true }, { ready: false }] },
          outputs: {
            check: [[['draft.md', 'draft']], [['draft.md', 'unused']]],
          },
          expect: { state: 'finished', path: ['review', 'check'] },
        })
        yield* runPrompted(run.script)
        const task = yield* awaitTask(
          run.id,
          (t) => t.state === 'finished' || t.state === 'needs_decision',
        )
        assert.deepStrictEqual(Object.values(task.runs)[0]?.result, {
          ready: true,
        })
        assert.deepInclude(
          (yield* eventsOf(run.id)).find((e) => e.type === 'artifact.added')
            ?.payload,
          { path: 'draft.md', size: 5 },
        )
        assert.deepStrictEqual((yield* run.observe())?.problems, [
          { kind: 'unused', stage: 'check', entry: 2 },
          { kind: 'unused_output', stage: 'check', entry: 2 },
        ])
      }),
    ),
)

it.effect(
  'a late run start buys another 30 seconds, messages and polls do not',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const live = yield* TestClock.withLive(Clock.Clock)
        let ms = 0
        const now = vi
          .spyOn(live, 'monotonicTimeNanosUnsafe')
          .mockImplementation(() => BigInt(ms) * 1_000_000n)
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()))
        const run = yield* startCase(project, { ...example, stages: {} })
        assert.isUndefined(yield* run.observe())
        yield* TestClock.adjust(60_000)
        ms = 29_999
        const { run: id, attempt } = yield* claimOf(run.id)
        assert.isUndefined(yield* run.observe())
        for (ms of [30_000, 59_998]) {
          yield* appendEvents({
            run: id,
            attempt,
            key: String(ms),
            events: [
              { type: 'agent.message', payload: { text: 'still here' } },
            ],
          })
          assert.isUndefined(yield* run.observe())
        }
        ms = 59_999
        const stalled = yield* run.observe()
        assert.deepStrictEqual(stalled?.actual, {
          state: 'open',
          stage: 'check',
          path: ['review', 'check'],
        })
        assert.includeDeepMembers(stalled?.problems ?? [], [
          { kind: 'stall', event: 'run.started' },
        ])
      }),
    ),
)

it.effect(
  'a completed read counts before the observer checks the deadline',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const live = yield* TestClock.withLive(Clock.Clock)
        let ms = 0
        const now = vi
          .spyOn(live, 'monotonicTimeNanosUnsafe')
          .mockImplementation(() => BigInt(ms) * 1_000_000n)
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()))
        const run = yield* startCase(project, { ...example, stages: {} })
        assert.isUndefined(yield* run.observe())
        yield* succeed(run.id, { ready: true })
        ms = 29_000
        const read = thread.readThread
        const page = vi
          .spyOn(thread, 'readThread')
          .mockImplementationOnce((...args) =>
            read(...args).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  ms = 30_000
                }),
              ),
            ),
          )
        yield* Effect.addFinalizer(() => Effect.sync(() => page.mockRestore()))
        assert.deepStrictEqual((yield* run.observe())?.actual, {
          state: 'finished',
          path: ['review', 'check'],
        })
      }),
    ),
)

it.effect(
  'one rejection leaves the revision waiting; a second answer approves it',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: review
  stages:
    review:
      loop:
        max: 2
        stages:
          draft:
            agent: planner
            prompt: Draft a plan.
            result: { type: object, properties: { draft: { type: string } } }
          accept:
            needs: draft
            approval: { who: approver }
`)
        const path = ['review', 'draft', 'accept', 'draft', 'accept']
        for (const accept of [['reject'], ['reject', 'approve']] as const) {
          const expect =
            accept.length === 1
              ? ({ state: 'waiting', stage: 'accept', path } as const)
              : ({ state: 'finished', path } as const)
          const run = yield* startCase(project, {
            ...example,
            stages: {},
            gates: { accept },
            expect,
          })
          yield* succeed(run.id, { draft: 'first' })
          assert.isUndefined(yield* run.observe())
          yield* succeed(run.id, { draft: 'revised' })
          assert.deepStrictEqual(yield* run.observe(), {
            expected: expect,
            actual: expect,
            problems: [],
          })
          assert.deepStrictEqual((yield* run.observe())?.problems, [])
          if (accept.length === 1)
            assert.deepStrictEqual(
              (yield* readOpenGate(run.id, 'accept')).subject,
              { draft: 'revised' },
            )
        }
      }),
    ),
)

it.effect(
  'a typed signal finishes even when the expected approval was skipped',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: draft
  stages:
    draft:
      agent: planner
      prompt: Draft a plan.
    accept:
      needs: draft
      when: "'review' in task.labels"
      approval: { who: approver }
    publish:
      needs: accept
      signal: {}
      passes: result.payload.revision == 2
`)
        const checked = {
          ...example,
          stages: {},
          gates: {
            accept: ['approve'],
            publish: [{ payload: { revision: 2 } }],
          },
          expect: { state: 'finished', path: ['draft', 'accept', 'publish'] },
        } as const
        const reviewed = yield* startCase(project, {
          ...checked,
          task: { ...example.task, labels: ['review'] },
        })
        yield* succeed(reviewed.id, {})
        assert.deepStrictEqual((yield* reviewed.observe())?.problems, [])
        const run = yield* startCase(project, {
          ...checked,
          gates: {
            ...checked.gates,
            publish: [...checked.gates.publish, { payload: null }],
          },
        })
        yield* succeed(run.id, {})
        const report = yield* run.observe()
        assert.deepStrictEqual(report?.actual, {
          state: 'finished',
          path: ['draft', 'publish'],
        })
        assert.deepStrictEqual(report?.problems, [
          { kind: 'path', position: 2 },
          { kind: 'unused', gate: 'accept', opening: 1 },
          { kind: 'unused', gate: 'publish', opening: 2 },
        ])
      }),
    ),
)

it('sessions share an entry only within the same stage', () => {
  const { script, problems } = stageScript({
    edit: [{ text: 'one' }, { text: 'two' }],
  })
  const session = (stage: string, key: string) =>
    script(1, '', {
      env: { NIGEL_STAGE: stage, NIGEL_IDEMPOTENCY_KEY: key },
    })
  const first = session('edit', 'a')
  session('constructor', 'a')
  assert.notDeepEqual(session('edit', 'b'), first)
  assert.deepStrictEqual(session('edit', 'a'), first)
  assert.deepStrictEqual(problems(), [
    { kind: 'missing', stage: 'constructor', entry: 1 },
  ])
})

it.effect(
  'the default start repeats only the check and submits both typed results',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const run = yield* startCase(project, example)
        assert.isUndefined(yield* run.observe())
        const { claimStage, nextPrompt } = yield* runPrompted(run.script)
        yield* claimStage(run.id, 'check', 2)
        yield* nextPrompt
        const task = yield* awaitTask(run.id, (t) => t.state === 'finished')
        assert.deepStrictEqual(
          Object.values(task.runs).map((r) => r.result),
          [{ ready: false }, { ready: true }],
        )
        assert.deepStrictEqual((yield* run.observe())?.actual, example.expect)
        assert.deepStrictEqual((yield* run.observe())?.problems, [])
        const [created] = yield* thread.readThread(yield* Database, run.id)
        assert.deepInclude(created?.actor, { kind: 'user', id: 'test' })
        assert.deepInclude(created?.payload, {
          title: 'Review the draft',
          body: '',
          labels: [],
          start: 'review',
        })
      }),
    ),
)

it.effect(
  'a replacement attempt replays the interrupted entry before the next round',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const run = yield* startCase(project, example)
        const prompt = firstPrompt(yield* queuedRun(run.id), 1)
        const received = yield* Deferred.make<void>()
        let first: unknown
        const runner = yield* runWithFakes(
          (turn, message, session) => {
            first = run.script(turn, message, session)
            return [
              { type: 'call', name: 'get_task', args: {} },
              { type: 'hang' },
            ]
          },
          {
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                prompt.adapter(fake).start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, args) =>
                      Effect.tap(spec.tools.call(name, args), (reply) =>
                        name === 'get_task' && reply.ok
                          ? Deferred.succeed(received, undefined)
                          : Effect.void,
                      ),
                  },
                }),
            }),
          },
        )
        // Why: stopping at dispatch can interrupt the call instead of the hang.
        yield* prompt.accepted
        yield* awaiting(
          'get_task reply before replay',
          Deferred.await(received),
        )
        yield* runner.stop
        assert.strictEqual(runner.sessions[0]?.interrupts, 1)
        const replay = yield* runPrompted(run.script)
        yield* replay.claimStage(run.id, 'check', 2)
        yield* replay.nextPrompt
        const task = yield* awaitTask(run.id, (t) => t.state === 'finished')
        assert.deepStrictEqual(first, [
          {
            type: 'call',
            name: 'submit_result',
            args: { result: { ready: false } },
          },
        ])
        assert.lengthOf(replay.sessions, 2)
        assert.strictEqual(Object.values(task.runs)[0]?.attempt, 2)
        assert.deepStrictEqual((yield* run.observe())?.problems, [])
      }),
    ),
)

it.effect(
  'a skipped alternate start has an empty path and leaves its inputs unused',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const task = { ...example.task, start: 'edit' }
        const expect = { state: 'finished', path: [] } as const
        const skipped = yield* startCase(project, {
          ...example,
          task,
          stages: {},
          expect,
        })
        assert.deepStrictEqual((yield* skipped.observe())?.problems, [])
        const wrong = yield* startCase(project, {
          ...example,
          task,
          stages: { edit: [{}] },
          expect: { ...expect, path: ['edit'] },
        })
        assert.deepStrictEqual(yield* wrong.observe(), {
          expected: { state: 'finished', path: ['edit'] },
          actual: expect,
          problems: [
            { kind: 'path', position: 1 },
            { kind: 'unused', stage: 'edit', entry: 1 },
          ],
        })
        const refused = yield* Effect.flip(
          startCase(project, { ...example, task: { ...task, start: 'check' } }),
        )
        assert.match(refused.message, /no start/)
      }),
    ),
)

it.effect(
  'an alternate start runs on the declared harness and waits at an unanswered gate',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles(
          withProcess(
            {
              ...files,
              'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
                'claude-code',
                'editor',
              ),
            },
            `${process}    publish:
      needs: edit
      signal: {}
`,
          ),
        )
        const expect = {
          state: 'waiting',
          stage: 'publish',
          path: ['edit', 'publish'],
        } as const
        const run = yield* startCase(project, {
          ...example,
          task: { ...example.task, start: 'edit', labels: ['edit'] },
          stages: { edit: [{}] },
          expect,
        })
        yield* runPrompted(run.script, { harness: { name: 'editor' } })
        yield* awaitTask(run.id, (t) => t.state === 'waiting')
        assert.deepStrictEqual(yield* run.observe(), {
          expected: expect,
          actual: expect,
          problems: [],
        })
      }),
    ),
)

it.effect(
  'the loop owns the decision even though the path ends at its check',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const run = yield* startCase(project, {
          ...example,
          stages: { check: [{ ready: false }, { ready: false }] },
          expect: {
            state: 'needs_decision',
            stage: 'check',
            reason: 'stopped',
            path: ['review', 'check'],
          },
        })
        const { claimStage, nextPrompt } = yield* runPrompted(run.script)
        yield* claimStage(run.id, 'check', 2)
        yield* nextPrompt
        yield* awaitTask(run.id, (t) => t.state === 'needs_decision')
        const result = yield* run.observe()
        assert.deepStrictEqual(result?.actual, {
          state: 'needs_decision',
          stage: 'review',
          reason: 'not_passed',
          path: example.expect.path,
        })
        assert.deepStrictEqual(result?.problems, [
          { kind: 'path', position: 3 },
          { kind: 'stage' },
          { kind: 'reason' },
        ])
      }),
    ),
)

it.effect(
  'a missing result names its entry and fails independently of the state',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(process)
        const run = yield* startCase(project, {
          ...example,
          stages: { check: [{ ready: false }] },
        })
        const { claimStage, nextPrompt } = yield* runPrompted(run.script)
        yield* claimStage(run.id, 'check', 2)
        yield* nextPrompt
        yield* awaitTask(run.id, (t) => t.state === 'needs_decision')
        assert.deepStrictEqual((yield* run.observe())?.problems, [
          { kind: 'state' },
          { kind: 'missing', stage: 'check', entry: 2 },
        ])
      }),
    ),
)
