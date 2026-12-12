import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Logger } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import type { AttemptOver } from '../../src/runs/confirm.ts'
import { canonical } from '../../src/store/canonical.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { sha256 } from '../../src/store/hash.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  chain,
  eventsOf,
  newTask,
  queuedRun,
  withProcess,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { passing } from '../helpers/runner.ts'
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
        const form = yield* inProcess
        const firstBeat = yield* Deferred.make<void>()
        const ended = yield* Deferred.make<void>()
        const { sandboxes, sessions, beats } = yield* runWithFakes(
          [{ type: 'say', text: 'setup-value agent-value auth-value' }, submit],
          {
            overrides: {
              heartbeat: (input) =>
                Effect.tap(form.heartbeat(input), () =>
                  Deferred.succeed(firstBeat, undefined),
                ),
              end: (input) =>
                Effect.tap(form.end(input), () =>
                  Deferred.succeed(ended, undefined),
                ),
            },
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
        // The database runs in real time. Let the first beat finish before
        // advancing through the second and keep time still after checkout.
        yield* untilTask(id, () => sandboxes[0]?.commands.length === 4)
        yield* TestClock.adjust(1000)
        yield* Deferred.await(firstBeat)
        yield* TestClock.adjust(2000)
        yield* Deferred.await(ended)
        const task = yield* foldTask(yield* Database, id)
        assert.strictEqual(task.state, 'finished')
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
  'sends only the first events of the attempt and one final count',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { messages } = defaults.runs
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(defaults.runs, { messages })
          }),
        )
        Object.assign(defaults.runs, { messages: 3 })
        const { batches } = yield* runWithFakes([
          { type: 'tool_call', id: 'a', kind: 'read', title: 'first' },
          { type: 'say', text: 'x'.repeat(65537) },
          { type: 'tool_call', id: 'b', kind: 'edit', title: 'second' },
          { type: 'notice', text: 'still here' },
          submit,
        ])
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepStrictEqual(
          batches.flatMap((b) => b.events.map((e) => e.type)),
          [
            'run.tools',
            'tool.call',
            'tool.call',
            'agent.message',
            'harness.notice',
            'harness.notice',
          ],
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'harness.notice')
            .map((e) => e.payload),
          [
            { text: 'still here' },
            {
              text: 'Left out 3 agent messages and tool calls above the limit of the attempt.',
            },
          ],
        )
      }),
    ),
)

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
  'a refused tool call fails toward the adapter and frees the place before another heartbeat',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'wait', duration: 1500 }, submit],
          { places: 1, overrides: { heartbeat: () => Effect.never } },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        yield* untilTask(id, (t) => t.runs[run]?.over === true)
        assert.deepInclude(sessions[0]?.refusal, {
          _tag: 'AttemptRefusedError',
          why: 'ended',
        })
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
          way: 'confirmed',
        })
      }),
    ),
)

it.effect(
  'masks the session credential in permission decisions and sub-agent names',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        yield* runWithFakes([
          {
            type: 'permission',
            id: 'p',
            kind: 'read',
            subject: 'read auth-value',
            title: 'check auth-value',
            allow: [
              {
                type: 'tool_call',
                id: 'a',
                kind: 'read',
                title: 'file',
                subAgent: 'helper auth-value',
              },
            ],
            deny: [],
          },
          submit,
        ])
        yield* untilTask(id, (t) => t.state === 'finished')
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'permission.decided')?.payload,
          {
            subject: 'read ***',
            title: 'check ***',
            decision: 'allow',
          },
        )
        assert.deepInclude(
          events.find((e) => e.type === 'tool.call')?.payload,
          { sub_agent: 'helper ***' },
        )
        assert.notInclude(JSON.stringify(events), 'auth-value')
      }),
    ),
)

it.effect(
  'answers from the first matching permission rule and records why',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles({
          ...withProcess(files, plan),
          'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
            'permissions:',
            `permissions:
  - { kind: read, match: '*', decision: deny }
  - { kind: '*', match: 'a.[x]+**b*c', decision: allow }
  - { kind: edit, match: 'a*', decision: ask }
  - { kind: execute, match: 'x?', decision: deny }`,
          ),
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const cases = [
          ['read', 'a.[x]+bc', 'deny', 1],
          ['edit', 'a.[x]+\nbbc', 'allow', 2],
          ['edit', 'a.[x]+bc', 'allow', 2],
          ['edit', 'aZxbc', 'deny', 3],
          ['execute', 'x?', 'deny', 4],
          ['execute', 'xx?', 'allow', undefined],
          ['execute', 'x?\n', 'allow', undefined],
        ] as const
        const { sessions } = yield* runWithFakes([
          ...cases.map(([kind, subject], i) => ({
            type: 'permission' as const,
            id: String(i),
            kind,
            subject,
            title: 'Check',
            allow: [{ type: 'say' as const, text: 'allow' }],
            deny: [{ type: 'say' as const, text: 'deny' }],
          })),
          submit,
        ])
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.isTrue(sessions[0]?.ended)
        const thread = yield* readThread(yield* Database, id)
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'permission.decided')
            .map(({ actor, trust, payload }) => ({ actor, trust, payload })),
          cases.map(
            ([kind, subject, decision, rule]) =>
              ({
                actor: { kind: 'runner', id: 'runner-1' },
                trust: 'agent',
                payload: {
                  kind,
                  subject,
                  title: 'Check',
                  decision,
                  ...(rule !== undefined && { rule }),
                },
              }) as const,
          ),
        )
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'agent.message')
            .map((e) => e.payload),
          cases.map((c) => ({ text: c[2] })),
        )
        assert.isFalse(thread.some((e) => e.type === 'harness.notice'))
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
  'a lost end reply keeps the first outcome and confirms without charging the retry delay',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* losing(yield* inProcess, [
          { call: 'end', when: 'after' },
        ])
        const confirmations: AttemptOver[] = []
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'wait', duration: 1200 }, submit],
          {
            places: 1,
            overrides: {
              ...form,
              confirm: (input) =>
                Effect.tap(form.confirm(input), (reply) =>
                  Effect.sync(() => {
                    assert.isFalse(reply.held)
                    confirmations.push(input)
                  }),
                ),
            },
          },
        )
        const task = yield* untilTask(id, () => confirmations.length > 0)
        assert.strictEqual(task.state, 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepStrictEqual(confirmations, [
          { run, attempt: 1, activeMs: task.activeMs },
        ])
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'run.ended'),
          1,
        )
      }),
    ),
)

it.effect(
  'after a lease expires a late heartbeat closes the attempt and logs abandoned cleanup without a notice',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const online = yield* Deferred.make<void>()
        const replies: boolean[] = []
        const logs: unknown[] = []
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'hang' }],
          {
            places: 1,
            overrides: {
              claim: (input) =>
                replies.length ? Effect.succeed(undefined) : form.claim(input),
              heartbeat: (input) =>
                Effect.andThen(Deferred.await(online), form.heartbeat(input)),
              confirm: (input) =>
                Effect.tap(form.confirm(input), (reply) =>
                  Effect.sync(() => {
                    replies.push(reply.held)
                  }),
                ),
            },
            cleanup: Effect.sleep(16_000),
          },
        ).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(message)
              }),
            ]),
          ),
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* passing('65 seconds')
        const expired = yield* eventsOf(id)
        assert.strictEqual(expired.at(-1)?.type, 'run.lease_expired')
        assert.isFalse(sessions[0]?.ended)
        yield* Deferred.succeed(online, undefined)
        yield* untilTask(id, () => replies.length > 0)
        assert.deepStrictEqual(replies, [false])
        assert.isTrue(sandboxes[0]?.ended)
        assert.deepStrictEqual(yield* eventsOf(id), expired)
        assert.deepInclude(logs, [
          'Attempt cleanup timed out',
          { run, attempt: 1, resource: 'session' },
        ])
        yield* TestClock.adjust(1000)
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
)

it.effect(
  'a refused batch after a move ends the waiting run without interrupting and releases the next stage',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes(
          [
            {
              type: 'call',
              name: 'ask',
              args: { questions: [{ text: 'Which port?' }] },
            },
            { type: 'wait', duration: 1500 },
            { type: 'say', text: 'obsolete' },
            { type: 'hang' },
          ],
          { places: 1, overrides: { heartbeat: () => Effect.never } },
        )
        yield* untilTask(id, (t) => t.runs[run]?.state === 'waiting')
        yield* moveTask({
          task: id,
          stage: 'implement',
          writer: 'person',
          actor: alice,
        })
        const task = yield* untilTask(id, (t) =>
          Object.values(t.runs).some(
            (r) => r.stage === 'implement' && r.holder === 'runner-1',
          ),
        )
        assert.deepInclude(task.runs[run], { over: true, holder: null })
        assert.isAtLeast(task.runs[run]?.activeMs ?? 0, 1500)
        assert.isTrue(sessions[0]?.ended)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        assert.isTrue(sandboxes[0]?.ended)
        const events = yield* eventsOf(id)
        const over = events.findIndex((e) => e.type === 'run.over')
        assert.deepInclude(events[over]?.payload, { way: 'confirmed' })
        assert.isAbove(
          events.findLastIndex((e) => e.type === 'run.queued'),
          over,
        )
        assert.isFalse(
          events.some(
            (e) => e.type === 'agent.message' || e.type === 'harness.notice',
          ),
        )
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

const action = `process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
      secrets: [ACCESS]
      env: { NIGEL_RESULT_FILE: ignored }
`

it.effect('an action needs its secret before opening a sandbox', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(action)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const { sandboxes } = yield* runWithFakes([], { adapter: null })
      const task = yield* untilTask(id, (t) => t.runs[run]?.over === true)
      assert.strictEqual(task.runs[run]?.reason, 'secret_missing')
      assert.deepStrictEqual(
        (yield* eventsOf(id)).find((e) => e.type === 'harness.notice')?.payload,
        { text: 'Missing secret: ACCESS' },
      )
      assert.isEmpty(sandboxes)
    }),
  ),
)

it.effect(
  'an action streams masked output without an adapter and reads its own file after exit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, action),
          'environments/docker-node.yaml': `sandbox: docker
secrets: [INSTALL]
setup: [prepare]
start: [fetch]`,
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes, beats } = yield* runWithFakes([], {
          adapter: null,
          secrets: [
            ['INSTALL', 'setup-value'],
            ['ACCESS', 'action-value'],
          ],
          answer: (command) =>
            command === 'npm test'
              ? {
                  takes: 4000,
                  stderr: ['action-', 'value\n'],
                  result: { ok: false, exit_code: 7, note: 'action-value' },
                }
              : { stdout: [command] },
        })
        yield* untilTask(id, () => sandboxes[0]?.commands.length === 3)
        const box = sandboxes[0]
        assert.isDefined(box)
        const [setup, start, check] = box.commands
        const root = `/fake/${run}-1`
        const path = check?.env.NIGEL_RESULT_FILE
        assert.isDefined(path)
        assert.isTrue(path.startsWith(`${root}/temp/`))
        assert.strictEqual(box.files.get(path)?.length, 0)
        assert.strictEqual(setup?.env.INSTALL, 'setup-value')
        assert.isUndefined(setup?.env.ACCESS)
        assert.isUndefined(start?.env.INSTALL)
        assert.isUndefined(start?.env.ACCESS)
        assert.deepStrictEqual(check, {
          command: ['/bin/sh', '-c', 'npm test'],
          cwd: `${root}/workspace`,
          input: [],
          env: {
            ...start?.env,
            ACCESS: 'action-value',
            NIGEL_RESULT_FILE: path,
          },
        })
        yield* untilTask(id, () =>
          beats.some((b) =>
            b.attempts.some((a) => a.run === run && a.activeMs > 0),
          ),
        )
        assert.isFalse(box.ended)
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type.endsWith('.output'))
            .map((e) => e.payload),
          [
            {
              command: 'prepare',
              phase: 'setup',
              stream: 'out',
              text: 'prepare',
            },
            { command: 'fetch', phase: 'start', stream: 'out', text: 'fetch' },
            { command: 'npm test', stream: 'error', text: '***\n' },
          ],
        )
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(task.runs[run]?.result, {
          ok: true,
          exit_code: 0,
          note: '***',
        })
        assert.isTrue(box.ended)
      }),
    ),
)

it.effect(
  'a failed check ends the round and the next implementation passes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: build
  stages:
    build:
      loop:
        stages:
          implement:
            agent: planner
            prompt: Implement the plan.
          check:
            needs: implement
            run: npm test
            environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        let checks = 0
        const { sessions } = yield* runWithFakes([submit], {
          answer: (command) =>
            command === 'npm test'
              ? {
                  end: { kind: 'exited', code: ++checks === 1 ? 1 : 0 },
                  stdout: ['{"ok":true,"ignored":1}'],
                }
              : {},
        })
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 2)
        assert.deepStrictEqual(
          Object.values(task.runs).map((r) => [r.stage, r.state, r.result]),
          [
            ['implement', 'succeeded', {}],
            ['check', 'succeeded', { ok: false, exit_code: 1 }],
            ['implement', 'succeeded', {}],
            ['check', 'succeeded', { ok: true, exit_code: 0 }],
          ],
        )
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
          {
            type: 'tool_call',
            id: '1',
            kind: 'read',
            title: 'file\0',
            subAgent: 'helper\0',
          },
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
          {
            id: '1',
            kind: 'read',
            title: 'file�',
            status: 'started',
            sub_agent: 'helper�',
          },
          {
            id: '1',
            kind: 'read',
            title: 'file�',
            status: 'completed',
            sub_agent: 'helper�',
          },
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
  'calls every discovered tool and records the prompt and definitions the session received',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        let tools: EngineTools['tools'] = []
        const accepted: string[] = []
        const args: Record<string, unknown> = {
          get_task: {},
          post_update: { text: 'Planning' },
          ask: { questions: [{ text: 'Which port?' }] },
          submit_result: submit.args,
          add_artifact: { url: 'https://example.org' },
          add_follow_up: {
            key: 'docs',
            title: 'Document port',
            reason: 'Missing',
          },
          remember: { key: 'port', text: '8080' },
        }
        const { sessions, sandboxes } = yield* runWithFakes(
          (turn) =>
            tools
              .filter(({ name }) => (name === 'ask') === (turn === 1))
              .sort(
                (a, b) =>
                  Number(a.name === 'submit_result') -
                  Number(b.name === 'submit_result'),
              )
              .map(({ name }) => ({ type: 'call', name, args: args[name] })),
          {
            harness: { subAgents: true },
            connected: Effect.never,
            adapter: (fake) => ({
              ...fake,
              start: (spec) => {
                tools = spec.tools.tools
                return fake.start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, input) =>
                      Effect.tap(spec.tools.call(name, input), (reply) =>
                        Effect.sync(() => {
                          if (reply.ok) accepted.push(name)
                        }),
                      ),
                  },
                })
              },
            }),
          },
        )
        yield* untilTask(id, (t) => t.runs[run]?.state === 'waiting')
        yield* answerQuestion({
          task: id,
          actor: alice,
          writer: 'person',
          question: 1,
          text: '8080',
        })
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(accepted.sort(), Object.keys(args).sort())
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepInclude(sandboxes[0], {
          id: `${run}-1`,
          image: 'node:24',
          ended: true,
        })
        const events = yield* eventsOf(id)
        const spec = events.find((e) => e.type === 'run.spec')?.payload as {
          delegation: boolean
          prompt: { digest: string }
          harness: { versions: string[] }
        }
        assert.deepStrictEqual(spec.harness.versions, ['1.2.3'])
        assert.deepInclude(spec, { delegation: true })
        assert.deepInclude(sessions[0], {
          delegation: true,
          ended: true,
          keys: [`${run}:1:message:1`, `${run}:1:message:2`],
        })
        assert.strictEqual(
          sessions[0]?.messages[0],
          yield* readContent(yield* Database, id, spec.prompt.digest),
        )
        const definitions = []
        for (const tool of tools) {
          definitions.push({
            name: tool.name,
            digest: sha256(yield* canonical(tool)),
          })
        }
        assert.deepStrictEqual(
          events.find((e) => e.type === 'run.tools')?.payload,
          {
            runner: 'runner-1',
            attempt: 1,
            servers: [
              {
                name: 'nigel',
                tools: definitions,
              },
            ],
          },
        )
      }),
    ),
)
