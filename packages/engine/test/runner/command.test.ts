import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import type { CommandAnswer } from '../../src/sandbox/fake.ts'
import { SandboxFileError } from '../../src/sandbox/types.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { withStore } from '../helpers/store.ts'

const action = Effect.fnUntraced(function* (
  answer: CommandAnswer | SandboxFileError,
  options = '',
) {
  const { project } = yield* applyProcess(`process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
      ${options}
`)
  const { id } = yield* createTask(newTask(project))
  const run = yield* queuedRun(id)
  const reads: string[] = []
  const { sandboxes } = yield* runWithFakes([], {
    answer: (command) =>
      command === 'npm test' && !(answer instanceof SandboxFileError)
        ? { stdout: 'checking', ...answer }
        : {},
    provider: (fake) => ({
      ...fake,
      create: (spec) =>
        Effect.map(fake.create(spec), (sandbox) => ({
          ...sandbox,
          spawn: (command, options) =>
            command[2] === 'npm test' && answer instanceof SandboxFileError
              ? Effect.fail(answer)
              : sandbox.spawn(command, options),
          readFile: (path, limit) => {
            reads.push(path)
            return sandbox.readFile(path, limit)
          },
        })),
    }),
  })
  const task = yield* untilTask(
    id,
    (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
  )
  assert.isTrue(sandboxes[0]?.ended)
  const events = (yield* eventsOf(id)).filter((e) =>
    ['action.output', 'harness.notice', 'run.ended', 'run.retried'].includes(
      e.type,
    ),
  )
  if (!(answer instanceof SandboxFileError))
    assert.deepInclude(events[0]?.payload, { text: 'checking' })
  return { task, run: task.runs[run], reads, events }
})

it.effect(
  'a provider that refuses spawn also explains why the action is queued again',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, run, reads, events } = yield* action(
          new SandboxFileError({
            reason: 'not_found',
            message: 'No workspace',
            cause: undefined,
          }),
        )
        assert.strictEqual(task.state, 'open')
        assert.strictEqual(run?.state, 'queued')
        assert.isEmpty(reads)
        assert.deepStrictEqual(
          events.map((e) => e.type),
          ['harness.notice', 'run.retried'],
        )
        assert.deepInclude(events[0]?.payload, {
          text: 'Command could not start: No workspace',
        })
        assert.deepInclude(events[1]?.payload, { reason: 'could_not_run' })
      }),
    ),
)

it.effect('a signal fails the action without a verdict or a retry', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task, run, reads, events } = yield* action({
        end: { kind: 'signaled', signal: 'SIGTERM' },
      })
      assert.strictEqual(task.state, 'needs_decision')
      assert.deepInclude(run, { state: 'failed', reason: 'command_killed' })
      assert.isEmpty(reads)
      assert.deepStrictEqual(
        events.map((e) => e.type),
        ['action.output', 'harness.notice', 'run.ended'],
      )
      assert.deepInclude(events[1]?.payload, {
        text: 'Command ended by SIGTERM.',
      })
      assert.deepInclude(events[2]?.payload, { reason: 'command_killed' })
    }),
  ),
)

it.effect(
  'a command that never started records the provider detail before retrying',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, run, reads, events } = yield* action({
          end: { kind: 'not_started', detail: 'No shell: setup-value' },
        })
        assert.strictEqual(task.state, 'open')
        assert.strictEqual(run?.state, 'queued')
        assert.isEmpty(reads)
        assert.deepStrictEqual(
          events.map((e) => e.type),
          ['action.output', 'harness.notice', 'run.retried'],
        )
        assert.deepInclude(events[1]?.payload, {
          text: 'Command could not start: No shell: ***',
        })
        assert.deepInclude(events[2]?.payload, { reason: 'could_not_run' })
      }),
    ),
)

it.effect(
  'only a declared exit code queues a retry instead of handing in a verdict',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const answer = { end: { kind: 'exited', code: 75 } } as const
        const ordinary = yield* Effect.scoped(action(answer))
        assert.deepInclude(ordinary.run, {
          state: 'succeeded',
          result: { ok: false, exit_code: 75 },
        })
        assert.lengthOf(ordinary.reads, 1)
        const { task, run, reads, events } = yield* action(
          answer,
          'could_not_run: 75',
        )
        assert.strictEqual(task.state, 'open')
        assert.strictEqual(run?.state, 'queued')
        assert.isNotNull(run?.nextTry)
        assert.isEmpty(reads)
        assert.deepStrictEqual(
          events.map((e) => e.type),
          ['action.output', 'run.retried'],
        )
        assert.deepInclude(events[1]?.payload, {
          reason: 'reported_could_not_run',
        })
      }),
    ),
)

it.effect(
  'the action deadline ends the command without reporting the runner’s signal',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, run, reads, events } = yield* action(
          { takes: '5 seconds', result: { late: true } },
          'timeout: 2s',
        )
        assert.strictEqual(task.state, 'needs_decision')
        assert.deepInclude(run, {
          state: 'failed',
          reason: 'timeout',
          activeMs: 2000,
        })
        assert.isEmpty(reads)
        assert.deepStrictEqual(
          events.map((e) => e.type),
          ['action.output', 'run.ended'],
        )
        assert.deepInclude(events[1]?.payload, { reason: 'timeout' })
      }),
    ),
)
