import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
  withProcess,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const

it.effect(
  'setup, start and the harness get only their own variables and mask the whole attempt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, plan),
          'agents/planner.md': `---
harness: { type: claude-code, auth: AUTH }
environment: docker-node
secrets: [ACCESS]
---
Plan.`,
          'environments/docker-node.yaml': `sandbox: docker
env: { PATH: /tools, HOME: /ignored, TMPDIR: /ignored, ACCESS: public }
secrets: [INSTALL]
setup: [prepare, install]
start: [fetch, checkout]`,
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes, sessions, beats } = yield* runWithFakes(
          [{ type: 'say', text: 'setup-value agent-value auth-value' }, submit],
          {
            secrets: [
              ['INSTALL', 'setup-value'],
              ['ACCESS', 'agent-value'],
              ['AUTH', 'auth-value'],
            ],
            answer: (command) =>
              command === 'install'
                ? { stdout: ['setup-', 'value'] }
                : command === 'checkout'
                  ? { takes: 3000, stderr: [new Uint8Array([255, 0])] }
                  : {},
          },
        )
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        const root = `/fake/${run}-1`
        const key = sessions[0]?.env.NIGEL_IDEMPOTENCY_KEY
        assert.isDefined(key)
        const base = {
          PATH: '/tools',
          LANG: 'C',
          TERM: 'dumb',
          HOME: `${root}/home`,
          TMPDIR: `${root}/temp`,
          ACCESS: 'public',
          NIGEL_PROJECT: project,
          NIGEL_TASK_ID: id,
          NIGEL_RUN_ID: run,
          NIGEL_STAGE: 'plan',
          NIGEL_ATTEMPT: '1',
          NIGEL_IDEMPOTENCY_KEY: key,
        }
        assert.deepStrictEqual(
          sandboxes[0]?.commands,
          ['prepare', 'install', 'fetch', 'checkout'].map((command, i) => ({
            command: ['/bin/sh', '-c', command],
            env: i < 2 ? { ...base, INSTALL: 'setup-value' } : base,
            cwd: `${root}/workspace`,
            input: [],
          })),
        )
        assert.deepStrictEqual(sessions[0]?.env, {
          ...base,
          ACCESS: 'agent-value',
          AUTH: 'auth-value',
        })
        assert.isAtLeast(beats.length, 2)
        assert.strictEqual(beats[1]?.attempts[0]?.activeMs, 0)
        assert.isBelow(task.runs[run]?.activeMs ?? Infinity, 3000)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events.filter((e) => e.type === 'setup.output').map((e) => e.payload),
          [
            { command: 'install', phase: 'setup', stream: 'out', text: '***' },
            {
              command: 'checkout',
              phase: 'start',
              stream: 'error',
              text: '��',
            },
          ],
        )
        assert.deepStrictEqual(
          events.find((e) => e.type === 'agent.message')?.payload,
          { text: '*** *** ***' },
        )
      }),
    ),
)

for (const end of [
  { kind: 'exited', code: 17 },
  { kind: 'signaled', signal: 'SIGTERM' },
  { kind: 'not_started', detail: 'No shell' },
] as const) {
  it.effect(
    `a failed command stops preparation before the session: ${end.kind}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plan)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const { sessions, sandboxes } = yield* runWithFakes([], {
            answer: () => ({ end, stderr: 'failure' }),
          })
          const task = yield* untilTask(id, (t) => t.state === 'needs_decision')
          assert.strictEqual(task.runs[run]?.state, 'failed')
          const events = yield* eventsOf(id)
          assert.deepInclude(
            events.find((e) => e.type === 'run.ended')?.payload,
            { reason: 'setup_failed', active_ms: 0 },
          )
          assert.deepInclude(
            events.find((e) => e.type === 'setup.output')?.payload,
            { text: 'failure' },
          )
          assert.lengthOf(sandboxes[0]?.commands ?? [], 1)
          assert.isEmpty(sessions)
        }),
      ),
  )
}

it.effect(
  'a start command still running after thirty minutes ends the attempt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes([], {
          answer: (command) =>
            command === 'git fetch origin' ? { takes: '31 minutes' } : {},
        })
        yield* untilTask(id, () => sandboxes[0]?.commands.length === 3)
        yield* TestClock.adjust('30 minutes')
        const task = yield* untilTask(id, (t) => t.state === 'needs_decision')
        assert.strictEqual(task.runs[run]?.state, 'failed')
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.ended')?.payload,
          { reason: 'setup_timeout', active_ms: 0 },
        )
        assert.isTrue(sandboxes[0]?.ended)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 3)
        assert.isEmpty(sessions)
      }),
    ),
)

it.effect(
  'a missing auth secret fails before sandbox creation without a retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes } = yield* runWithFakes([], {
          secrets: [['GITHUB_TOKEN', 'setup-value']],
        })
        const task = yield* untilTask(id, (t) => t.state === 'needs_decision')
        assert.deepInclude(task.runs[run], { state: 'failed', attempt: 1 })
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'run.ended')?.payload,
          { reason: 'secret_missing', active_ms: 0 },
        )
        assert.deepStrictEqual(
          events.find((e) => e.type === 'harness.notice')?.payload,
          { text: 'Missing secret: ANTHROPIC_API_KEY' },
        )
        assert.isEmpty(sandboxes)
      }),
    ),
)

it.effect(
  'a heartbeat ends a cancelled hanging attempt and frees its place',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes(
          [submit, { type: 'hang' }],
          { places: 1 },
        )
        yield* untilTask(id, (t) => t.runs[run]?.result != null)
        const next = yield* createTask(newTask(project))
        const waiting = yield* queuedRun(next.id)
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        const task = yield* untilTask(id, (t) => t.runs[run]?.over === true)
        assert.strictEqual(task.state, 'cancelled')
        assert.deepInclude(task.runs[run], {
          state: 'cancelled',
          holder: null,
          result: null,
        })
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.over')?.payload,
          { way: 'confirmed' },
        )
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        yield* untilTask(next.id, (t) => t.runs[waiting]?.result != null)
      }),
    ),
)

it.effect(
  'explains why an action could not run before reporting the failure',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes } = yield* runWithFakes([])
        yield* untilTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued',
        )
        const events = yield* eventsOf(id)
        const retry = events.findIndex((e) => e.type === 'run.retried')
        assert.deepInclude(events[retry]?.payload, {
          reason: 'could_not_run',
          active_ms: 0,
        })
        assert.deepStrictEqual(events[retry - 1], {
          type: 'harness.notice',
          payload: { text: 'This runner runs no action yet.' },
        })
        assert.isEmpty(sandboxes)
      }),
    ),
)

it.effect(
  'renews both places together, takes the queued run when one frees and reports nothing on scope close',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const db = yield* Database
        const create = Effect.gen(function* () {
          yield* TestClock.adjust(1)
          const { id } = yield* createTask(newTask(project))
          return { id, run: yield* queuedRun(id) }
        })
        const a = yield* create
        const b = yield* create
        const c = yield* create
        const records = yield* Effect.scoped(
          Effect.gen(function* () {
            const fakes = yield* runWithFakes(
              [
                { type: 'wait', duration: 2000 },
                submit,
                { type: 'wait', duration: 3000 },
              ],
              { places: 2 },
            )
            yield* untilTask(b.id, (t) => t.runs[b.run]?.result != null)
            assert.strictEqual(
              (yield* foldTask(db, c.id)).runs[c.run]?.state,
              'queued',
            )
            yield* untilTask(a.id, (t) => t.state === 'finished')
            const shared = fakes.beats.filter(
              (beat) => beat.attempts.length === 2,
            )
            const [first, second] = shared
            assert.isDefined(first)
            assert.isDefined(second)
            assert.strictEqual(second.at - first.at, 1000)
            assert.deepStrictEqual(
              first.attempts.map((x) => [x.run, x.attempt]),
              [
                [a.run, 1],
                [b.run, 1],
              ],
            )
            assert.deepStrictEqual(
              second.attempts,
              first.attempts.map((x) => ({
                ...x,
                activeMs: x.activeMs + 1000,
              })),
            )
            yield* untilTask(c.id, (t) => t.runs[c.run]?.result != null)
            yield* untilTask(b.id, (t) => t.state === 'finished')
            return fakes
          }),
        )
        assert.strictEqual(
          (yield* foldTask(db, c.id)).runs[c.run]?.state,
          'running',
        )
        assert.deepStrictEqual(
          records.sessions.map((s) => s.ended),
          [true, true, true],
        )
        assert.deepStrictEqual(
          records.sandboxes.map((s) => s.ended),
          [true, true, true],
        )
      }),
    ),
)

it.effect(
  'sends a full batch immediately and the next message within half a second of a quiet turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { batches } = yield* runWithFakes([
          ...Array.from({ length: 51 }, (_, i) => ({
            type: 'say' as const,
            text: String(i),
          })),
          { type: 'wait', duration: 2000 },
          submit,
        ])
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(
          batches.map((b) => [b.key, b.events.length]),
          [
            [`${run}:1:batch:1`, 1],
            [`${run}:1:batch:2`, 50],
            [`${run}:1:batch:3`, 1],
          ],
        )
        const [, full, last] = batches
        assert.isDefined(full)
        assert.isDefined(last)
        assert.isAtMost(last.at - full.sent, 500)
        assert.isAtLeast(task.runs[run]?.activeMs ?? 0, 2000)
      }),
    ),
)

it.effect(
  'keeps the order around engine calls and only the usage the harness reported',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        yield* runWithFakes([
          { type: 'say', text: 'first\0' },
          { type: 'call', name: 'post_update', args: { text: 'second\0' } },
          { type: 'tool_call', id: '1', kind: 'read', title: 'file\0' },
          { type: 'usage', cost: { usd: 0.2, source: 'price_table' } },
          { type: 'usage', tokens: [{ model: 'm\0', kind: 'in', count: 4 }] },
          { type: 'notice', text: 'notice\0' },
          submit,
          { type: 'compact', summary: 'summary\0' },
        ])
        yield* untilTask(id, (t) => t.state === 'finished')
        const events = yield* eventsOf(id)
        const turn = events.slice(
          events.findIndex((e) => e.type === 'run.tools') + 1,
          events.findIndex((e) => e.type === 'run.ended'),
        )
        assert.deepStrictEqual(
          turn.map((e) => e.type),
          [
            'agent.message',
            'update.posted',
            'tool.call',
            'tool.call',
            'usage',
            'usage',
            'harness.notice',
            'result.submitted',
            'session.compacted',
          ],
        )
        assert.deepStrictEqual(turn.map((e) => e.payload).slice(0, 7), [
          { text: 'first�' },
          { text: 'second�' },
          { id: '1', kind: 'read', title: 'file�', status: 'started' },
          { id: '1', kind: 'read', title: 'file�', status: 'completed' },
          { cost: { usd: 0.2, source: 'harness' } },
          { tokens: [{ model: 'm�', kind: 'in', count: 4 }] },
          { text: 'notice�' },
        ])
        assert.deepStrictEqual(turn.at(-1)?.payload, {
          attempt: 1,
          summary: 'summary�',
        })
      }),
    ),
)

it.effect(
  'starts the session with the recorded prompt and tools and closes it before reporting success',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes([submit])
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepInclude(sandboxes[0], {
          id: `${run}-1`,
          image: 'node:24',
          ended: true,
        })
        const events = yield* eventsOf(id)
        const spec = events.find((e) => e.type === 'run.spec')?.payload as {
          prompt: { digest: string }
          harness: { versions: string[] }
        }
        assert.deepStrictEqual(spec.harness.versions, ['1.2.3'])
        assert.deepInclude(sessions[0], {
          ended: true,
          keys: [`${run}:1:message:1`],
          messages: [
            yield* readContent(yield* Database, id, spec.prompt.digest),
          ],
        })
        assert.deepStrictEqual(
          events.find((e) => e.type === 'run.tools')?.payload,
          {
            runner: 'runner-1',
            attempt: 1,
            servers: [
              {
                name: 'nigel',
                tools: [
                  {
                    name: 'submit_result',
                    digest:
                      '4b3ab45639fcda12980d943bc67c7c262d9d9443af00bb000604d7f595505732',
                  },
                  {
                    name: 'post_update',
                    digest:
                      'f4f4bc32e860de12882e13767f76cfc8a206bad756c50c6f9d377c0b144397bf',
                  },
                ],
              },
            ],
          },
        )
      }),
    ),
)
