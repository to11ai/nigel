import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { expect, test } from 'vitest'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { maskerOf, outputCap, outputStream } from '../../src/runner/step.ts'
import {
  SandboxFileError,
  type SandboxProvider,
} from '../../src/sandbox/types.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { eventsOf, newTask, queuedRun, withProcess } from '../helpers/engine.ts'
import {
  advanceToSuccessor,
  awaitAttemptState,
  awaitTask,
  runWithFakes,
} from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const setup = { command: 'prepare', phase: 'setup', stream: 'out' } as const
const action = { command: 'check', stream: 'error' } as const
const blocks = (text: string, of: typeof setup | typeof action = setup) =>
  outputStream(maskerOf([]), of).read(Buffer.from(text))

test('the mark counts whole missing characters and follows the type of the oldest retained block', () => {
  const cap = outputCap(5, 6)
  expect(cap.write(blocks('ab😀c'))).toEqual(blocks('ab'))
  expect(cap.write(blocks('€xy'))).toEqual([])
  expect(cap.write(blocks('🙂!', action))).toEqual([])
  expect([...cap.end()]).toEqual([
    { type: 'setup.output', payload: { left_out: 9 } },
    ...blocks('y'),
    ...blocks('🙂!', action),
  ])
})

test('a character straddling the head still fits at the exact attempt limit', () => {
  const cap = outputCap(5, 6)
  expect(cap.write(blocks('ab😀12345'))).toEqual(blocks('ab'))
  expect([...cap.end()]).toEqual(blocks('😀12345'))
})

test('a narrow payload still drains a four-byte character in one step', () => {
  const empty = JSON.stringify({ ...action, command: '', text: '' })
  const command = 'x'.repeat(
    defaults.thread.payload - Buffer.byteLength(empty) - 18,
  )
  const stream = outputStream(maskerOf([]), { ...action, command })
  const cap = outputCap(0, 4)
  const read = stream.read(Buffer.from('😀'))
  expect(read).toHaveLength(1)
  cap.write(read)
  const held = cap.end()
  expect(held.next().value?.payload).toHaveProperty('text', '😀')
  expect(held.next().done).toBe(true)
})

test('one-byte writes share held blocks up to the event limit without joining streams', () => {
  const cap = outputCap(4, 32 * 1024)
  const out = outputStream(maskerOf([]), setup)
  const error = outputStream(maskerOf([]), { ...setup, stream: 'error' })
  cap.write(blocks('head'))
  const byte = Buffer.from('x')
  for (let i = 0; i < 32 * 1024; i++) cap.write(out.read(byte))
  cap.write(error.read(Buffer.from('!')))
  const held = [...cap.end()]
  expect(held).toHaveLength(4)
  expect(held).toEqual([
    { type: 'setup.output', payload: { left_out: 1 } },
    ...blocks('x'.repeat(16384)),
    ...blocks('x'.repeat(16383)),
    ...error.read(Buffer.from('!')),
  ])
})

test('alternating single bytes drain lazily in stream order after the tail wraps', () => {
  const cap = outputCap(4, 257)
  const streams = (['out', 'error'] as const).map((stream) =>
    outputStream(maskerOf([]), { ...setup, stream }),
  )
  for (let i = 0; i < 1000; i++) {
    const source = streams[i % 2]
    assert.isDefined(source)
    cap.write(source.read(Buffer.from(String(i % 10))))
  }
  const held = cap.end()
  expect(held.next().value).toEqual({
    type: 'setup.output',
    payload: { left_out: 739 },
  })
  for (let i = 743; i < 1000; i++) {
    expect(held.next().value?.payload).toEqual({
      ...setup,
      stream: i % 2 ? 'error' : 'out',
      text: String(i % 10),
    })
  }
  expect(held.next().done).toBe(true)
})

const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const
const prepare = Effect.fnUntraced(function* (process: string) {
  const { outputHeadBytes, outputTailBytes, batchEvents } = defaults.runner
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Object.assign(defaults.runner, {
        outputHeadBytes,
        outputTailBytes,
        batchEvents,
      })
    }),
  )
  Object.assign(defaults.runner, { outputHeadBytes: 8, outputTailBytes: 6 })
  const { project } = yield* applyFiles({
    ...withProcess(yield* fixtureFiles, process),
    'environments/docker-node.yaml': `sandbox: docker
secrets: [GITHUB_TOKEN]
setup: [prepare]
start: [fetch]`,
  })
  const { id } = yield* createTask(newTask(project))
  return { id, run: yield* queuedRun(id) }
})

const longCheck = (command: string) =>
  command === 'check'
    ? { takes: '1 minute' as const, stderr: '12345678discardfinish' }
    : {}

// Why: the command scope closes at expiry, before the last output batch
// reaches the store and the worker releases the sandbox.
function commandScope(run: string, command: string) {
  const spawned = Deferred.makeUnsafe<void>()
  const closed = Deferred.makeUnsafe<void>()
  const reads: string[] = []
  const provider = (fake: SandboxProvider): SandboxProvider => ({
    ...fake,
    create: (spec) =>
      Effect.map(fake.create(spec), (sandbox) => ({
        ...sandbox,
        spawn: (args, options) =>
          Effect.tap(sandbox.spawn(args, options), () =>
            spec.id === `${run}-1` && args[2] === command
              ? Effect.andThen(
                  Effect.addFinalizer(() =>
                    Deferred.succeed(closed, undefined),
                  ),
                  Deferred.succeed(spawned, undefined),
                )
              : Effect.void,
          ),
        readFile: (path, limit) => {
          reads.push(path)
          return sandbox.readFile(path, limit)
        },
      })),
  })
  return {
    provider,
    reads,
    spawned: awaiting(`${command} spawn ${run}:1`, Deferred.await(spawned)),
    closed: Deferred.isDone(closed),
  }
}

const headReceipt = Effect.fnUntraced(function* (
  run: string,
  type: 'setup.output' | 'action.output',
) {
  const api = yield* inProcess
  const started = yield* Deferred.make<void>()
  const stored = yield* Deferred.make<void>()
  const append: RunnerForm['append'] = (batch) => {
    if (
      batch.run !== run ||
      batch.attempt !== 1 ||
      batch.events[0]?.type !== type
    )
      return api.append(batch)
    return Effect.andThen(
      Deferred.succeed(started, undefined),
      Effect.tap(api.append(batch), () => Deferred.succeed(stored, undefined)),
    )
  }
  return {
    append,
    started: Deferred.isDone(started),
    stored: awaiting(`${type} ${run}:1`, Deferred.await(stored)),
  }
})

for (const change of ['move', 'cancel']) {
  it.effect(
    `${change} ends the action without waiting for stop or sending its tail`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run } = yield* prepare(`process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
`)
          // Why one event: the head fills a batch without a timer racing the reader.
          Object.assign(defaults.runner, { batchEvents: 1 })
          const head = yield* headReceipt(run, 'action.output')
          const { stop, sandboxes, batches, beats } = yield* runWithFakes([], {
            answer: longCheck,
            overrides: { append: head.append },
          })
          yield* head.stored
          yield* TestClock.adjust(2000)
          const stopping = yield* Effect.forkChild(stop, {
            startImmediately: true,
          })
          const input = { task: id, writer: 'person', actor: alice } as const
          if (change === 'move') yield* moveTask({ ...input, stage: 'check' })
          else yield* cancelTask(input)
          // Let a heartbeat sent before cancellation finish, then send one more.
          yield* beats.at(-1)?.settled ?? Effect.void
          yield* TestClock.adjust(defaults.runner.heartbeatMs)
          yield* Fiber.join(stopping)
          const task = yield* foldTask(yield* Database, id)
          assert.isTrue(sandboxes[0]?.ended)
          assert.strictEqual(
            task.state,
            change === 'move' ? 'open' : 'cancelled',
          )
          const ended = task.runs[run]
          assert.deepInclude(ended, {
            attempt: 1,
            state: 'cancelled',
            holder: null,
            over: true,
          })
          assert.isAtLeast(ended?.activeMs ?? 0, 2000)
          assert.isBelow(ended?.activeMs ?? 0, 5000)
          const thread = yield* eventsOf(id)
          assert.deepInclude(
            thread.find((e) => e.type === 'run.over')?.payload,
            { way: 'confirmed' },
          )
          assert.deepStrictEqual(
            thread
              .filter(
                (e) =>
                  e.type === 'action.output' || e.type === 'harness.notice',
              )
              .map((e) => e.payload),
            [{ ...action, text: '12345678' }],
          )
          assert.lengthOf(batches, 1)
        }),
      ),
  )
}

for (const repeatable of [true, false]) {
  it.effect(
    `stop ends a running action after 15 seconds (repeatable: ${repeatable})`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run } = yield* prepare(`process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
      repeatable: ${repeatable}
`)
          const check = commandScope(run, 'check')
          const { stop, sandboxes } = yield* runWithFakes([], {
            answer: longCheck,
            provider: check.provider,
          })
          yield* check.spawned
          const stopping = yield* Effect.forkChild(stop, {
            startImmediately: true,
          })
          yield* TestClock.adjust(14_999)
          assert.isFalse(yield* check.closed)
          yield* TestClock.adjust(1)
          assert.isTrue(yield* check.closed)
          yield* Fiber.join(stopping)
          assert.isTrue(sandboxes[0]?.ended)
          assert.isEmpty(check.reads)
          const task = yield* foldTask(yield* Database, id)
          assert.strictEqual(task.state, repeatable ? 'open' : 'needs_decision')
          assert.deepInclude(
            task.runs[run],
            repeatable
              ? { state: 'queued', lostAttempts: 0 }
              : { state: 'failed', reason: 'outcome_unknown' },
          )
          const thread = yield* eventsOf(id)
          assert.deepStrictEqual(
            thread
              .filter(
                (e) =>
                  e.type === 'action.output' || e.type === 'harness.notice',
              )
              .map((e) => e.payload),
            [
              { ...action, text: '12345678' },
              { left_out: 7 },
              { ...action, text: 'finish' },
              {
                text: repeatable
                  ? 'The runner stopped and ended the command. It gave the run back.'
                  : 'The runner stopped and ended the command. It did not give the run back.',
              },
            ],
          )
          assert.isBelow(
            thread.findIndex((e) => e.type === 'harness.notice'),
            thread.findIndex(
              (e) => e.type === (repeatable ? 'run.released' : 'run.ended'),
            ),
          )
        }),
      ),
  )
}

for (const end of [
  { kind: 'signaled', signal: 'SIGTERM' },
  { kind: 'not_started', detail: 'No shell' },
] as const) {
  it.effect(`the held output precedes the command notice: ${end.kind}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* prepare(`process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
`)
        const started = end.kind === 'signaled'
        yield* runWithFakes([], {
          answer: (command) =>
            command === 'check'
              ? { end, stderr: started ? 'discardfinish' : '' }
              : command === 'prepare'
                ? { stdout: started ? '12345678' : '12345678discardfinish' }
                : {},
        })
        yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events
            .filter(
              (e) =>
                e.type === 'setup.output' ||
                e.type === 'action.output' ||
                e.type === 'harness.notice',
            )
            .map((e) => e.payload),
          [
            { ...setup, text: '12345678' },
            { left_out: 7 },
            { ...(started ? action : setup), text: 'finish' },
            {
              text: started
                ? 'Command ended by SIGTERM.'
                : 'Command could not start: No shell',
            },
          ],
        )
      }),
    ),
  )
}

it.effect(
  'the held setup output precedes a notice that the result file could not be created',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* prepare(`process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
`)
        const { sandboxes } = yield* runWithFakes([], {
          answer: (command) =>
            command === 'prepare' ? { stdout: '12345678discardfinish' } : {},
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                writeFile: (path, bytes) =>
                  !path.endsWith('/result.json')
                    ? sandbox.writeFile(path, bytes)
                    : Effect.fail(
                        new SandboxFileError({
                          reason: 'not_a_file',
                          message: 'Directory',
                          cause: undefined,
                        }),
                      ),
              })),
          }),
        })
        yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued',
        )
        assert.lengthOf(sandboxes[0]?.commands ?? [], 2)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events
            .filter(
              (e) => e.type === 'setup.output' || e.type === 'harness.notice',
            )
            .map((e) => e.payload),
          [
            { ...setup, text: '12345678' },
            { left_out: 7 },
            { ...setup, text: 'finish' },
            { text: 'Could not create result file: Directory' },
          ],
        )
      }),
    ),
)

for (const end of [
  'success',
  'failure',
  'timeout',
  'cancel',
  'stop',
] as const) {
  it.effect(
    `agent preparation streams the head and handles its tail on ${end}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run } = yield* prepare(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Plan.
`)
          // Why hold: even a successful preparation can finish before the head receipt.
          const short = end !== 'timeout'
          if (short) Object.assign(defaults.runner, { batchEvents: 1 })
          const receipt = yield* headReceipt(run, 'setup.output')
          const preparing = commandScope(run, 'prepare')
          const { sessions, sandboxes, batches, stop } = yield* runWithFakes(
            [submit],
            {
              overrides: { append: receipt.append },
              provider: preparing.provider,
              secrets: [
                ['GITHUB_TOKEN', 'short'],
                ['ANTHROPIC_API_KEY', 'short'],
              ],
              answer: (command) => {
                if (command !== 'prepare') return { stderr: 'ok' }
                return {
                  stdout: '12345678discardABCD',
                  takes: short ? '5 seconds' : '31 minutes',
                  end: { kind: 'exited', code: end === 'failure' ? 1 : 0 },
                }
              },
            },
          )
          if (!short) {
            yield* preparing.spawned
            yield* TestClock.adjust(defaults.runner.batchMs - 1)
            assert.isFalse(yield* receipt.started)
            yield* TestClock.adjust(1)
          }
          yield* receipt.stored
          const head = { ...setup, text: '12345678' }
          const prefix = yield* eventsOf(id)
          assert.deepStrictEqual(
            prefix.slice(
              prefix.findLastIndex((e) => e.type === 'run.spec') + 1,
            ),
            [{ type: 'setup.output', payload: head }],
          )
          if (end === 'stop') {
            yield* stop
            const thread = yield* eventsOf(id)
            assert.strictEqual(thread.at(-1)?.type, 'run.released')
            assert.deepStrictEqual(
              thread
                .filter((e) => e.type === 'setup.output')
                .map((e) => e.payload),
              [head, { left_out: 5 }, { ...setup, text: 'rdABCD' }],
            )
            return
          }
          if (end === 'cancel') {
            yield* cancelTask({ task: id, writer: 'person', actor: alice })
            yield* TestClock.adjust(defaults.runner.heartbeatMs)
          } else if (end === 'timeout') {
            yield* TestClock.adjust(
              defaults.runner.setupMs - defaults.runner.batchMs - 1,
            )
            assert.isFalse(yield* preparing.closed)
            yield* TestClock.adjust(1)
            assert.isTrue(yield* preparing.closed)
          } else yield* TestClock.adjust('5 seconds')
          const task = yield* awaitTask(
            id,
            (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
          )
          const thread = yield* eventsOf(id)
          const output = thread.filter((e) => e.type === 'setup.output')
          assert.isTrue(sandboxes[0]?.ended)
          if (end === 'timeout')
            assert.strictEqual(task.runs[run]?.reason, 'setup_timeout')
          if (end === 'cancel') {
            assert.strictEqual(task.state, 'cancelled')
            assert.deepStrictEqual(
              output.map((e) => e.payload),
              [head],
            )
            assert.lengthOf(batches, 1)
            return
          }
          const success = end === 'success'
          assert.strictEqual(
            task.state,
            success ? 'finished' : 'needs_decision',
          )
          assert.strictEqual(
            task.runs[run]?.state,
            success ? 'succeeded' : 'failed',
          )
          assert.lengthOf(sessions, success ? 1 : 0)
          assert.lengthOf(sandboxes[0]?.commands ?? [], success ? 2 : 1)
          assert.deepStrictEqual(
            output.map((e) => e.payload),
            [
              head,
              { left_out: success ? 7 : 5 },
              { ...setup, text: success ? 'ABCD' : 'rdABCD' },
              ...(success
                ? [
                    {
                      command: 'fetch',
                      phase: 'start',
                      stream: 'error',
                      text: 'ok',
                    },
                  ]
                : []),
            ],
          )
          assert.isBelow(
            thread.findLastIndex((e) => e.type === 'setup.output'),
            thread.findIndex(
              (e) => e.type === (success ? 'run.tools' : 'run.ended'),
            ),
          )
        }),
      ),
  )
}

it.effect(
  'one cap spans both streams and all commands, and the next prompt reads the masked end',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* prepare(`process:
  start: build
  stages:
    build:
      loop:
        stages:
          implement:
            agent: planner
            prompt: Implement.
          check:
            needs: implement
            run: check
            environment: docker-node
`)
        let checks = 0
        const { sessions } = yield* runWithFakes([submit], {
          answer: (command) =>
            command === 'prepare'
              ? { stdout: 'abcd' }
              : command === 'fetch'
                ? { stderr: 'efgh' }
                : {
                    stderr: ['badsetup-', 'valueFAIL'],
                    end: { kind: 'exited', code: ++checks === 1 ? 1 : 0 },
                  },
        })
        const check = yield* advanceToSuccessor(id, run)
        const retry = yield* advanceToSuccessor(id, check)
        const recheck = yield* advanceToSuccessor(id, retry)
        const task = yield* awaitAttemptState(id, recheck, 1, 'finished')
        assert.deepInclude(task.runs[check]?.result, { ok: false })
        const output = (yield* eventsOf(id)).filter(
          (e) => e.type === 'action.output',
        )
        assert.deepStrictEqual(
          output.map((e) => e.payload),
          [
            { left_out: 4 },
            { ...action, text: '**FAIL' },
            { left_out: 4 },
            { ...action, text: '**FAIL' },
          ],
        )
        assert.include(sessions[1]?.messages[0] ?? '', 'FAIL')
      }),
    ),
)
