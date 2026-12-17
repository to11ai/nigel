import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Metric, Scheduler, Sink, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { HarnessError, HarnessStartError } from '../../src/harness/types.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { SandboxError } from '../../src/sandbox/types.ts'
import { canonicalLimits } from '../../src/store/canonical.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask, queuedRun } from '../helpers/engine.ts'
import {
  applyTimedProcess,
  runWithFakes,
  untilTask,
} from '../helpers/execution.ts'
import { testRunner, withStore } from '../helpers/store.ts'

const queued = Effect.gen(function* () {
  // A tool can take 32 minutes before the 30 minutes of silence start.
  const { project } = yield* applyTimedProcess(
    '90m',
    `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a plan.
`,
  )
  const { id } = yield* createTask(newTask(project))
  const run = yield* queuedRun(id)
  const ended = Effect.fnUntraced(function* (reason: string) {
    const retry = reason === 'could_not_run'
    const task = yield* untilTask(
      id,
      (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
    )
    assert.strictEqual(task.runs[run]?.state, retry ? 'queued' : 'failed')
    if (retry) assert.strictEqual(task.state, 'open')
    else
      assert.deepInclude(task, {
        state: 'needs_decision',
        reason: `run_failed:${reason}`,
      })
    const events = yield* readThread(yield* Database, id)
    assert.deepInclude(
      events.find((e) => e.type === (retry ? 'run.retried' : 'run.ended'))
        ?.payload,
      { reason },
    )
    return events
      .filter((e) => e.type === 'harness.notice')
      .map((e) => {
        assert.deepStrictEqual(e.actor, testRunner)
        return (e.payload as { text: string }).text
      })
  })
  return { id, run, ended }
})

it.effect(
  'a sandbox lost during the retry of an accepted result cannot restart the work',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* queued
        const form = yield* losing(yield* inProcess, [
          { call: 'callTool', when: 'after' },
        ])
        const lost = yield* Deferred.make<void>()
        const { sessions } = yield* runWithFakes(
          [
            { type: 'call', name: 'submit_result', args: { result: {} } },
            { type: 'hang' },
          ],
          {
            places: 1,
            overrides: {
              callTool: (input) =>
                form
                  .callTool(input)
                  .pipe(
                    Effect.tapErrorTag('NoAnswerError', () =>
                      Deferred.succeed(lost, undefined),
                    ),
                  ),
            },
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  ended: Effect.as(
                    Effect.andThen(Deferred.await(lost), Effect.sleep(100)),
                    { reason: 'killed' as const },
                  ),
                })),
            }),
          },
        )
        const task = yield* untilTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        const events = yield* readThread(yield* Database, id)
        assert.lengthOf(
          events.filter((e) => e.type === 'result.submitted'),
          1,
        )
        assert.lengthOf(
          events.filter((e) => e.type === 'run.retried'),
          0,
        )
        assert.strictEqual(task.state, 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
)

it.effect.each([false, true])(
  'an unsolicited or orphaned helper fails the protocol (delegation: %s)',
  (delegation) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        yield* runWithFakes(
          [
            {
              type: 'sub_agent',
              status: 'started',
              execution: 2,
              parent: delegation ? 1 : null,
              name: 'check',
            },
            { type: 'fail', text: 'end' },
          ],
          {
            harness: { subAgents: delegation },
            adapter: (fake) => ({
              ...fake,
              start: (spec) => fake.start({ ...spec, delegation: true }),
            }),
          },
        )
        yield* ended('harness_protocol')
        assert.isFalse(
          (yield* readThread(yield* Database, id)).some(
            (e) => e.type === 'sub_agent.started',
          ),
        )
      }),
    ),
)

it.effect('a kept result wins even when the harness then disappears', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* queued
      yield* runWithFakes([
        { type: 'call', name: 'submit_result', args: { result: {} } },
        { type: 'break', reason: 'harness_gone' },
      ])
      const task = yield* untilTask(
        id,
        (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
      )
      assert.strictEqual(task.state, 'finished')
      assert.strictEqual(task.runs[run]?.state, 'succeeded')
    }),
  ),
)

it.effect(
  'a stream that closes without a turn end explains the protocol fault',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        yield* runWithFakes([], {
          places: 1,
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                events: Stream.empty,
              })),
          }),
        })
        assert.match((yield* ended('harness_protocol')).join(), /stream/)
      }),
    ),
)

for (const [reason, failure] of [
  ['rate_limit', 'could_not_run'],
  ['overloaded', 'could_not_run'],
  ['unreachable', 'could_not_run'],
  ['login', 'login'],
  ['quota', 'quota'],
  ['owner_limit', 'owner_limit'],
  ['unsupported', 'provider_refused'],
  ['refused', 'model_refused'],
  ['limit', 'harness_limit'],
  ['error', 'harness_error'],
  ['cancelled', 'harness_error'],
] as const)
  it.effect(`a turn stopped by ${reason} ends as ${failure}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const { sessions } = yield* runWithFakes([
          { type: 'stop', reason, detail: 'quota' },
        ])
        yield* ended(failure)
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
  )

for (const reason of [
  'harness_version',
  'tool_server',
  'protocol',
  'login',
  'mode_not_confirmed',
  'not_started',
] as const)
  it.effect(`a start refused for ${reason} sends nothing`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const { sessions } = yield* runWithFakes([], {
          places: 1,
          harness: {
            failStart:
              reason === 'mode_not_confirmed'
                ? { reason, requestedMode: 'auto\0', foundMode: 'manual' }
                : reason === 'not_started'
                  ? { reason, cause: undefined }
                  : { reason },
          },
        })
        const notices = yield* ended(
          reason === 'protocol'
            ? 'harness_protocol'
            : reason === 'mode_not_confirmed' || reason === 'not_started'
              ? 'could_not_run'
              : reason,
        )
        assert.lengthOf(notices, 1)
        assert.match(
          notices[0] ?? '',
          reason === 'mode_not_confirmed'
            ? /auto�.*manual/
            : new RegExp(reason),
        )
        assert.isEmpty(sessions)
      }),
    ),
  )

it.effect('a missing adapter explains the retry', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { ended } = yield* queued
      const { sandboxes } = yield* runWithFakes([], {
        places: 1,
        harness: { name: 'other' },
      })
      assert.match((yield* ended('could_not_run')).join(), /claude-code/)
      assert.isEmpty(sandboxes)
    }),
  ),
)

it.effect('a sandbox that cannot be created reports its fault', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { ended } = yield* queued
      yield* runWithFakes([], {
        places: 1,
        provider: (fake) => ({
          ...fake,
          create: () =>
            Effect.fail(
              new SandboxError({
                reason: 'not_created',
                message: `no space${'x'.repeat(65536)}`,
                cause: undefined,
              }),
            ),
        }),
      })
      const notices = yield* ended('could_not_run')
      assert.lengthOf(notices, 1)
      assert.match(notices.join(), /no space/)
    }),
  ),
)

for (const reason of ['harness_gone', 'protocol'] as const)
  for (const source of ['send', 'stream'] as const)
    it.effect(`${source} fails with ${reason}`, () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, ended } = yield* queued
          const { sessions } = yield* runWithFakes(
            [
              {
                type: 'tool_call',
                id: '1',
                kind: 'read',
                title: 'unfinished read',
                startOnly: true,
              },
              { type: 'break', reason },
            ],
            source === 'stream'
              ? { places: 1 }
              : {
                  places: 1,
                  adapter: (fake) => ({
                    ...fake,
                    start: (spec) =>
                      Effect.map(fake.start(spec), (session) => ({
                        ...session,
                        send: () =>
                          Effect.fail(
                            new HarnessError({
                              reason,
                              message: `send: ${reason}`,
                              cause: undefined,
                            }),
                          ),
                      })),
                  }),
                },
          )
          const notices = yield* ended(
            reason === 'protocol' ? 'harness_protocol' : 'could_not_run',
          )
          assert.match(notices.join(), new RegExp(reason))
          if (reason === 'harness_gone' && source === 'stream') {
            yield* TestClock.adjust('11 seconds')
            yield* untilTask(id, () => !!sessions[1]?.messages.length)
            assert.include(sessions[1]?.messages[0] ?? '', 'unfinished read')
          }
        }),
      ),
    )

it.effect(
  'a setup spawn can report sandbox loss before the end notification',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        yield* runWithFakes([], {
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: () =>
                  Effect.fail(
                    new SandboxError({
                      reason: 'ended',
                      message: 'lost container',
                      cause: undefined,
                    }),
                  ),
              })),
          }),
        })
        assert.match((yield* ended('could_not_run')).join(), /lost container/)
      }),
    ),
)

it.effect(
  'sandbox loss takes precedence over a simultaneous startup failure',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const lost = yield* Deferred.make<void>()
        yield* runWithFakes([], {
          harness: { failStart: { reason: 'protocol' } },
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.andThen(
                Deferred.succeed(lost, undefined),
                fake.start(spec),
              ),
          }),
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                ended: Effect.as(
                  Effect.andThen(Deferred.await(lost), Effect.yieldNow),
                  { reason: 'out_of_memory' as const },
                ),
              })),
          }),
        })
        assert.match((yield* ended('could_not_run')).join(), /out_of_memory/)
      }),
    ),
)

for (const command of ['npm ci', 'git fetch origin'])
  it.effect(
    `sandbox loss during ${command} retries before the harness starts`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { ended } = yield* queued
          const { sessions, sandboxes } = yield* runWithFakes([], {
            places: 1,
            answer: (name) => (name === command ? { takes: '31 minutes' } : {}),
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  ended: Effect.as(Effect.sleep('1 second'), {
                    reason: 'killed' as const,
                    detail: 'setup-value auth-value',
                  }),
                })),
            }),
          })
          assert.deepStrictEqual(yield* ended('could_not_run'), [
            'Sandbox ended: killed. *** ***',
          ])
          assert.strictEqual(sandboxes[0]?.commands.at(-1)?.command[2], command)
          assert.isTrue(sandboxes[0]?.ended)
          assert.isEmpty(sessions)
        }),
      ),
  )

for (const loss of ['sandbox loss', 'command pipe failure'])
  it.effect(`${loss} during a non-repeatable action needs a decision`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: publish
  stages:
    publish:
      run: publish
      environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes } = yield* runWithFakes([], {
          answer: (name) => (name === 'publish' ? { takes: '1 minute' } : {}),
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                ended:
                  loss === 'sandbox loss'
                    ? Effect.as(Effect.sleep('1 second'), {
                        reason: 'killed' as const,
                      })
                    : sandbox.ended,
                spawn: (command, options) =>
                  Effect.map(sandbox.spawn(command, options), (process) =>
                    loss === 'command pipe failure' && command[2] === 'publish'
                      ? {
                          ...process,
                          stdout: Stream.fail(
                            new SandboxError({
                              reason: 'ended',
                              message: 'pipe closed',
                              cause: undefined,
                            }),
                          ),
                        }
                      : process,
                  ),
              })),
          }),
        })
        const task = yield* untilTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        assert.strictEqual(sandboxes[0]?.commands.at(-1)?.command[2], 'publish')
        assert.strictEqual(task.runs[run]?.reason, 'outcome_unknown')
        assert.strictEqual(task.state, 'needs_decision')
      }),
    ),
  )

it.effect('a closed input does not hide a command that never started', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(`process:
  start: publish
  stages:
    publish:
      run: publish
      environment: docker-node
`)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      yield* runWithFakes([], {
        answer: (name) =>
          name === 'publish'
            ? { takes: 100, end: { kind: 'not_started', detail: 'no pipes' } }
            : {},
        provider: (fake) => ({
          ...fake,
          create: (spec) =>
            Effect.map(fake.create(spec), (sandbox) => ({
              ...sandbox,
              spawn: (command, options) =>
                Effect.map(sandbox.spawn(command, options), (process) =>
                  command[2] === 'publish'
                    ? {
                        ...process,
                        stdin: Sink.fail(
                          new SandboxError({
                            reason: 'ended',
                            message: 'closed input',
                            cause: undefined,
                          }),
                        ),
                      }
                    : process,
                ),
            })),
        }),
      })
      const task = yield* untilTask(
        id,
        (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
      )
      assert.strictEqual(task.runs[run]?.state, 'queued')
      const events = yield* readThread(yield* Database, id)
      assert.deepInclude(
        events.find((e) => e.type === 'run.retried')?.payload,
        { reason: 'could_not_run' },
      )
    }),
  ),
)

for (const operation of ['writeFile', 'readFile'] as const)
  it.effect(`a denied result ${operation} is not a lost sandbox`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: check
  stages:
    check:
      run: verify
      environment: docker-node
      repeatable: true
`)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sandboxes } = yield* runWithFakes([], {
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                [operation]: (path: string, bytes: Uint8Array) =>
                  operation === 'writeFile' && !path.endsWith('/result.json')
                    ? sandbox.writeFile(path, bytes)
                    : Effect.fail(
                        new SandboxError({
                          reason: 'not_supported',
                          message: 'access denied',
                          cause: undefined,
                        }),
                      ),
              })),
          }),
        })
        const task = yield* untilTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        if (operation === 'readFile')
          assert.strictEqual(task.runs[run]?.reason, 'result_invalid')
        else {
          assert.strictEqual(task.runs[run]?.state, 'queued')
          assert.isFalse(
            sandboxes[0]?.commands.some((c) => c.command[2] === 'verify'),
          )
          const events = yield* readThread(yield* Database, id)
          assert.deepStrictEqual(
            events.find((e) => e.type === 'harness.notice')?.payload,
            { text: 'Could not create result file: access denied' },
          )
        }
      }),
    ),
  )

it.effect(
  'losing the sandbox during the final append keeps the action result',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: publish
  stages:
    publish:
      run: publish
      environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const lost = yield* Deferred.make<void>()
        const form = yield* inProcess
        yield* runWithFakes([], {
          answer: (name) =>
            name === 'publish'
              ? { stdout: ['published'], result: { version: 2 } }
              : {},
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                ended: Effect.as(Deferred.await(lost), {
                  reason: 'killed' as const,
                }),
              })),
          }),
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(lost, undefined)
                yield* Effect.sleep(100)
                return yield* form.append(batch)
              }),
          },
        })
        const task = yield* untilTask(id, (t) => t.runs[run]?.over === true)
        assert.deepStrictEqual(task.runs[run]?.result, {
          ok: true,
          exit_code: 0,
          version: 2,
        })
        assert.strictEqual(task.state, 'finished')
        const events = yield* readThread(yield* Database, id)
        assert.lengthOf(
          events.filter((e) => e.type === 'action.output'),
          1,
        )
      }),
    ),
)

it.effect('a sandbox lost mid-turn leaves open calls in the next prompt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      const lost = yield* Deferred.make<void>()
      const { sessions, batches } = yield* runWithFakes(
        [
          {
            type: 'tool_call',
            id: '1',
            kind: 'read',
            title: 'unfinished read',
            startOnly: true,
          },
          { type: 'hang' },
        ],
        {
          places: 1,
          provider: (fake) => ({
            ...fake,
            create: Effect.fnUntraced(function* (spec) {
              const sandbox = yield* fake.create(spec)
              if (yield* Deferred.isDone(lost)) return sandbox
              return {
                ...sandbox,
                ended: Effect.as(Deferred.await(lost), {
                  reason: 'killed' as const,
                }),
              }
            }),
          }),
        },
      )
      yield* untilTask(id, () =>
        batches.some((b) => b.events.some((e) => e.type === 'tool.call')),
      )
      yield* Deferred.succeed(lost, undefined)
      assert.match((yield* ended('could_not_run')).join(), /killed/)
      yield* TestClock.adjust('11 seconds')
      yield* untilTask(id, () => !!sessions[1]?.messages.length)
      assert.include(sessions[1]?.messages[0] ?? '', 'unfinished read')
    }),
  ),
)

it.effect('a server refusal after start ends the wait without a prompt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { ended } = yield* queued
      const { sessions } = yield* runWithFakes([], {
        connected: Effect.never,
        adapter: (fake) => ({
          ...fake,
          engineTools: 'http',
          start: (spec) =>
            Effect.map(fake.start(spec), (session) => ({
              ...session,
              ready: Effect.fail(
                new HarnessStartError({
                  reason: 'tool_server',
                  message: 'Server refused',
                  cause: undefined,
                }),
              ),
            })),
        }),
      })
      yield* ended('tool_server')
      assert.deepInclude(sessions[0], { ended: true, messages: [] })
    }),
  ),
)

it.effect(
  'an HTTP session that never lists tools times out without a prompt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes([], {
          server: yield* ToolServer.http,
          adapter: (fake) => ({ ...fake, engineTools: 'http' }),
        })
        yield* untilTask(id, () => sessions.length === 1)
        yield* TestClock.adjust('5 minutes')
        assert.match((yield* ended('could_not_run')).join(), /5 min/)
        assert.deepInclude(sessions[0], { ended: true, messages: [] })
      }),
    ),
)

it.effect(
  'runner labels exclude task ids, content and ambient attributes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const tasks = yield* Effect.forEach(
          Array.from({ length: 16 }, (_, i) => i),
          (i) => createTask(newTask(project, { title: `planted-${i}` })),
        )
        yield* runWithFakes([{ type: 'stop', reason: 'quota' }], { places: 4 })
        // Claims pick the lowest task id first. Give each claim its own wait.
        for (const id of tasks.map((task) => task.id).sort())
          yield* untilTask(id, (task) => task.reason === 'run_failed:quota')
        const metrics = yield* Metric.snapshot
        const operations = [
          'startup',
          'first_output',
          'turn',
          'session_cleanup',
          'sandbox_cleanup',
        ]
        assert.lengthOf(metrics, operations.length)
        for (const operation of operations) {
          const sample = metrics.find(
            (m) => m.attributes?.operation === operation,
          )
          assert.deepStrictEqual(sample?.attributes, {
            operation,
            outcome: operation === 'first_output' ? 'incomplete' : 'success',
          })
          assert.deepInclude(sample?.state, { count: 16 })
        }
      }).pipe(
        Effect.provideService(Metric.CurrentMetricAttributes, {
          task: 'planted-text',
        }),
        Effect.provideService(Metric.MetricRegistry, new Map()),
      ),
    ),
)

it.effect('a broken registry leaves the run and its thread unchanged', () =>
  Effect.gen(function* () {
    const run = withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes([
          { type: 'stop', reason: 'quota' },
        ])
        const notices = yield* ended('quota')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        return {
          notices,
          events: (yield* readThread(yield* Database, id)).map((e) => e.type),
        }
      }),
    )
    const normal = yield* Effect.scoped(run)
    const broken: Metric.MetricRegistry = new Map()
    let tried = false
    broken.set = () => {
      tried = true
      throw new Error('measurement unavailable')
    }
    const actual = yield* Effect.scoped(run).pipe(
      Effect.provideService(Metric.MetricRegistry, broken),
    )
    assert.isTrue(tried)
    assert.deepStrictEqual(actual, normal)
  }),
)

for (const [first, total] of [
  [200, 900],
  [600, 900],
  [200, 1400],
] as const)
  it.effect(`first message at ${first} ms, idle at ${total} ms`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes([
          { type: 'wait', duration: first },
          say,
          say,
          { type: 'wait', duration: total - first },
          { type: 'stop', reason: 'quota' },
        ])
        // Why: timing starts at dispatch, but the fake starts waiting at receipt.
        yield* untilTask(id, () => !!sessions[0]?.messages.length, 'hold')
        yield* TestClock.adjust(first)
        yield* TestClock.adjust(total - first)
        yield* ended('quota')
        const metrics = yield* Metric.snapshot
        for (const [operation, sum] of [
          ['first_output', first],
          ['turn', total],
        ] as const) {
          const sample = metrics.find(
            (m) => m.attributes?.operation === operation,
          )
          assert.deepStrictEqual(sample?.attributes, {
            operation,
            outcome: 'success',
          })
          assert.deepInclude(sample?.state, { count: 1, sum })
        }
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
  )

const startupMetrics = Effect.map(Metric.snapshot, (metrics) =>
  metrics.filter(
    (m) =>
      m.attributes?.operation === 'startup' ||
      m.attributes?.operation === 'readiness',
  ),
)

for (const first of ['startup', 'readiness'])
  it.effect(`the runner measures ${first} first`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const starting = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const wait = (operation: string) =>
          Effect.andThen(
            Deferred.await(resume),
            Effect.sleep(operation === first ? 300 : 800),
          )
        yield* runWithFakes([{ type: 'stop', reason: 'quota' }], {
          adapter: (fake) => ({
            ...fake,
            engineTools: 'http',
            start: (spec) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(starting, undefined)
                yield* wait('startup')
                return yield* fake.start(spec)
              }),
          }),
          connected: wait('readiness'),
        })
        yield* Deferred.await(starting)
        // A wall clock correction changes neither elapsed interval.
        yield* TestClock.adjust(-100)
        yield* Deferred.succeed(resume, undefined)
        yield* ended('quota')
        const metrics = yield* startupMetrics
        assert.lengthOf(metrics, 2)
        for (const operation of ['startup', 'readiness']) {
          const sample = metrics.find(
            (m) => m.attributes?.operation === operation,
          )
          assert.strictEqual(sample?.id, 'nigel.runner.duration_ms')
          assert.deepStrictEqual(sample?.attributes, {
            operation,
            outcome: 'success',
          })
          assert.deepInclude(sample?.state, {
            count: 1,
            sum: operation === first ? 300 : 800,
          })
        }
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
  )

it.effect('a metric write cannot change the other endpoint', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      const ready = yield* Deferred.make<void>()
      const registry = yield* Metric.MetricRegistry
      const set = registry.set.bind(registry)
      registry.set = (key, value) => {
        if (value.attributes?.operation === 'startup')
          Deferred.doneUnsafe(ready, Effect.void)
        return set(key, value)
      }
      const { sandboxes } = yield* runWithFakes([], {
        places: 1,
        adapter: (fake) => ({
          ...fake,
          engineTools: 'http',
          start: () => Effect.never,
        }),
        connected: Deferred.await(ready),
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 5))
      yield* untilTask(id, () => sandboxes.length === 1)
      yield* TestClock.adjust('5 minutes')
      yield* ended('could_not_run')
      const metrics = yield* startupMetrics
      assert.deepStrictEqual(
        metrics.map((m) => m.attributes?.outcome),
        ['timeout', 'timeout'],
      )
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  ),
)

it.effect(
  'discovery during interrupted startup cleanup misses the deadline',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sandboxes } = yield* runWithFakes([], {
          places: 1,
          adapter: (fake) => ({
            ...fake,
            engineTools: 'http',
            start: () =>
              Effect.onInterrupt(Effect.never, () => Effect.sleep(2000)),
          }),
          connected: Effect.sleep(301000),
        })
        yield* untilTask(id, () => sandboxes.length === 1)
        yield* TestClock.adjust(302000)
        yield* ended('could_not_run')
        const metrics = yield* startupMetrics
        assert.lengthOf(metrics, 2)
        assert.deepStrictEqual(
          metrics.map((m) => m.attributes?.outcome),
          ['timeout', 'timeout'],
        )
        for (const sample of metrics)
          assert.deepInclude(sample.state, { count: 1, sum: 300000 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

for (const stalled of [true, false])
  it.effect(
    `startup and HTTP share five minutes: ${stalled ? 'stalled start' : 'late discovery'}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, ended } = yield* queued
          const { sessions, sandboxes } = yield* runWithFakes([], {
            places: 1,
            adapter: (fake) => ({
              ...fake,
              engineTools: 'http',
              start: (spec) =>
                Effect.andThen(
                  stalled ? Effect.never : Effect.sleep('4 minutes'),
                  fake.start(spec),
                ),
            }),
            connected: Effect.sleep(stalled ? '2 minutes' : '6 minutes'),
          })
          yield* untilTask(id, () => sandboxes.length === 1)
          yield* TestClock.adjust('5 minutes')
          assert.match((yield* ended('could_not_run')).join(), /5 min/)
          assert.isTrue(sandboxes[0]?.ended)
          if (!stalled)
            assert.deepInclude(sessions[0], { ended: true, messages: [] })
          const metrics = yield* startupMetrics
          assert.lengthOf(metrics, 2)
          const timeout = metrics.find(
            (m) => m.attributes?.outcome === 'timeout',
          )
          assert.strictEqual(
            timeout?.attributes?.operation,
            stalled ? 'startup' : 'readiness',
          )
          assert.deepInclude(timeout?.state, { count: 1, sum: 300000 })
          const success = metrics.find(
            (m) => m.attributes?.outcome === 'success',
          )
          assert.deepInclude(success?.state, {
            count: 1,
            sum: stalled ? 120000 : 240000,
          })
        }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
      ),
  )

it.effect(
  'a failed reminder reports the send fault without claiming delivery',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        yield* runWithFakes([], {
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                send: (message, key) =>
                  key.endsWith(':1')
                    ? session.send(message, key)
                    : Effect.andThen(
                        Effect.sleep(1000),
                        Effect.fail(
                          new HarnessError({
                            reason: 'protocol',
                            message: 'bad receipt',
                            cause: undefined,
                          }),
                        ),
                      ),
              })),
          }),
        })
        assert.deepStrictEqual(yield* ended('harness_protocol'), [
          'Harness: bad receipt',
        ])
      }),
    ),
)

it.effect(
  'an unfinished tool from a restart cannot hide a silent reminder',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes((turn) =>
          turn === 1
            ? [
                { type: 'idle', background: ['build'], after: '5 minutes' },
                { type: 'wait', duration: '6 minutes' },
                {
                  type: 'tool_call',
                  id: '1',
                  kind: 'read',
                  title: 'unfinished',
                  startOnly: true,
                },
              ]
            : [{ type: 'hang' }],
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* TestClock.adjust('11 minutes')
        yield* untilTask(id, () => sessions[0]?.messages.length === 2)
        yield* TestClock.adjust('5 minutes')
        yield* ended('harness_silent')
      }),
    ),
)

it.effect.each(['failure', 'refusal'])(
  'a queued confirming end survives a late receipt %s',
  (kind) =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const form = yield* inProcess
        yield* runWithFakes(
          (turn) =>
            turn === 1
              ? []
              : [
                  { type: 'notice', text: 'Building.' },
                  { type: 'wait', duration: 800 },
                  { type: 'notice', text: 'Build started.' },
                  { type: 'idle', background: ['build'], after: 2000 },
                  { type: 'stop', reason: 'quota' },
                ],
          {
            overrides: {
              append: (batch) =>
                batch.events.some((e) => e.type === 'harness.notice')
                  ? Effect.delay(form.append(batch), 1500)
                  : form.append(batch),
            },
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  send: (message, key) =>
                    key.endsWith(':1')
                      ? session.send(message, key)
                      : Effect.andThen(
                          session.send(message, key),
                          Effect.delay(
                            kind === 'refusal'
                              ? Effect.succeed('not_delivered' as const)
                              : Effect.fail(
                                  new HarnessError({
                                    reason: 'protocol',
                                    message: 'late failure',
                                    cause: undefined,
                                  }),
                                ),
                            1000,
                          ),
                        ),
                })),
            }),
          },
        )
        assert.match((yield* ended('quota')).join(), /Sent a reminder/)
      }),
    ),
)

it.effect('a reminder can end before either send receipt arrives', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { ended } = yield* queued
      const { sessions } = yield* runWithFakes(
        (turn) => (turn === 1 ? [] : [{ type: 'stop', reason: 'quota' }]),
        {
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                send: (message, key) =>
                  Effect.andThen(session.send(message, key), Effect.never),
              })),
          }),
        },
      )
      assert.match((yield* ended('quota')).join(), /Sent a reminder/)
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
    }),
  ),
)

it.effect('a turn can answer before the send receipt arrives', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      const { sessions } = yield* runWithFakes(
        [say, { type: 'stop', reason: 'quota' }],
        {
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                send: (message, key) =>
                  Effect.andThen(session.send(message, key), Effect.never),
              })),
          }),
        },
      )
      yield* untilTask(id, () => !!sessions[0]?.messages.length)
      yield* TestClock.adjust('5 minutes')
      yield* ended('quota')
    }),
  ),
)

it.effect(
  'the first send waits for HTTP and gets five fresh minutes for an event',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes([{ type: 'hang' }], {
          places: 1,
          adapter: (fake) => ({ ...fake, engineTools: 'http' }),
          connected: Effect.sleep('4 minutes'),
        })
        yield* untilTask(id, () => sessions.length === 1)
        yield* TestClock.adjust('3 minutes')
        assert.isEmpty(sessions[0]?.messages)
        yield* TestClock.adjust('1 minute')
        yield* untilTask(id, () => !!sessions[0]?.messages.length)
        yield* TestClock.adjust('4 minutes')
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust('1 minute')
        yield* ended('harness_silent')
        const metrics = yield* Metric.snapshot
        for (const operation of ['first_output', 'turn']) {
          const sample = metrics.find(
            (m) => m.attributes?.operation === operation,
          )
          assert.strictEqual(sample?.attributes?.outcome, 'timeout')
          assert.deepInclude(sample?.state, { count: 1, sum: 300000 })
        }
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect(
  'abandoned cleanups each leave one notice without changing the outcome',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions } = yield* runWithFakes(
          [{ type: 'stop', reason: 'quota' }],
          {
            places: 1,
            harness: { cleanup: Effect.never },
            sandboxCleanup: Effect.never,
          },
        )
        yield* untilTask(id, () => !!sessions[0]?.messages.length)
        yield* TestClock.adjust('31 seconds')
        const notices = yield* ended('quota')
        assert.lengthOf(notices, 2)
        assert.match(notices[0] ?? '', /session/)
        assert.match(notices[1] ?? '', /sandbox/)
        const metrics = yield* Metric.snapshot
        for (const operation of ['session_cleanup', 'sandbox_cleanup']) {
          const sample = metrics.find(
            (m) => m.attributes?.operation === operation,
          )
          assert.strictEqual(sample?.attributes?.outcome, 'timeout')
          assert.deepInclude(sample?.state, { count: 1, sum: 15000 })
        }
        assert.deepInclude((yield* outstandingExecutions)[0], {
          task: id,
          held: false,
          terminationPending: true,
          cleanupPending: true,
        })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

const say = { type: 'say', text: 'working' } as const
it.effect('a tool waiting behind a full batch prevents silence', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      const form = yield* inProcess
      const flushing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let answered = false
      const { sessions } = yield* runWithFakes(
        [
          ...Array.from({ length: 50 }, () => say),
          { type: 'wait', duration: '32 minutes' },
          { type: 'stop', reason: 'quota' },
        ],
        {
          places: 1,
          overrides: {
            append: (batch) =>
              batch.events.length === 50
                ? Effect.andThen(
                    Deferred.succeed(flushing, undefined),
                    Effect.andThen(Deferred.await(release), form.append(batch)),
                  )
                : form.append(batch),
          },
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.tap(fake.start(spec), () =>
                Effect.forkScoped(
                  Effect.gen(function* () {
                    yield* Deferred.await(flushing)
                    yield* Effect.sleep('1 second')
                    yield* spec.tools.call('post_update', { text: 'waiting' })
                    answered = true
                  }),
                ),
              ),
          }),
        },
      )
      yield* Deferred.await(flushing)
      yield* TestClock.adjust('31 minutes')
      yield* Deferred.succeed(release, undefined)
      yield* untilTask(id, () => answered || !!sessions[0]?.ended)
      assert.isTrue(answered)
      yield* TestClock.adjust('1 minute')
      assert.isEmpty(yield* ended('quota'))
    }),
  ),
)

it.effect(
  'a disconnected tool call survives a lost batch receipt and keeps later events',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const form = yield* inProcess
        const committed = yield* Deferred.make<void>()
        yield* runWithFakes(
          [
            say,
            { type: 'call', name: 'post_update', args: { text: 'posted' } },
            { type: 'say', text: 'later' },
            { type: 'stop', reason: 'quota' },
          ],
          {
            places: 1,
            overrides: {
              append: (batch) =>
                Effect.tap(form.append(batch), () => {
                  if (!batch.events.some((e) => e.type === 'agent.message'))
                    return Effect.void
                  return Effect.flatMap(
                    Deferred.succeed(committed, undefined),
                    (first) =>
                      first
                        ? Effect.fail(
                            new NoAnswerError({
                              message: 'Lost batch receipt',
                              cause: undefined,
                            }),
                          )
                        : Effect.void,
                  )
                }),
            },
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                fake.start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, args) =>
                      Effect.raceFirst(
                        spec.tools.call(name, args),
                        Effect.as(Deferred.await(committed), {
                          ok: false as const,
                          fault: 'limit' as const,
                          message: 'cancelled',
                        }),
                      ),
                  },
                }),
            }),
          },
        )
        yield* ended('quota')
        const events = yield* readThread(yield* Database, id)
        assert.deepStrictEqual(
          events
            .filter(
              (e) => e.type === 'agent.message' || e.type === 'update.posted',
            )
            .map((e) => e.payload),
          [{ text: 'working' }, { text: 'posted' }, { text: 'later' }],
        )
      }),
    ),
)

it.effect('a tool reply refused by the one step restarts silence', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      let args: unknown = null
      for (let i = 0; i <= canonicalLimits.nesting; i++) args = [args]
      const { sessions } = yield* runWithFakes(
        [
          { type: 'wait', duration: '4 minutes' },
          { type: 'call', name: 'post_update', args },
          { type: 'wait', duration: '2 minutes' },
          { type: 'stop', reason: 'quota' },
        ],
        { places: 1 },
      )
      yield* untilTask(id, () => !!sessions[0]?.messages.length)
      yield* TestClock.adjust('6 minutes')
      assert.isEmpty(yield* ended('quota'))
    }),
  ),
)

it.effect(
  'a late event cannot reset silence while a notice awaits its receipt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const form = yield* inProcess
        let delayed = false
        const { sessions, batches } = yield* runWithFakes(
          [
            say,
            { type: 'wait', duration: '31 minutes' },
            { type: 'stop', reason: 'quota' },
          ],
          {
            places: 1,
            overrides: {
              append: (batch) =>
                Effect.tap(form.append(batch), () => {
                  if (
                    delayed ||
                    !batch.events.some((e) => e.type === 'harness.notice')
                  )
                    return Effect.void
                  delayed = true
                  return Effect.sleep('27 minutes')
                }),
            },
          },
        )
        yield* untilTask(id, () => !!sessions[0]?.messages.length)
        yield* TestClock.adjust('1 second')
        yield* untilTask(id, () => batches.length === 2)
        yield* TestClock.adjust('5 minutes')
        yield* untilTask(id, () => delayed)
        yield* TestClock.adjust('26 minutes')
        assert.lengthOf(yield* ended('harness_silent'), 1)
      }),
    ),
)

it.effect(
  'a late event cannot beat an expired silence deadline between batches',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const { sessions, batches } = yield* runWithFakes(
          [
            { type: 'wait', duration: 125 },
            say,
            { type: 'wait', duration: 1_800_001 },
            { type: 'stop', reason: 'quota' },
          ],
          { places: 1 },
        )
        yield* untilTask(id, () => !!sessions[0]?.messages.length)
        yield* TestClock.adjust('1 second')
        yield* untilTask(id, () => batches.length === 2)
        yield* TestClock.adjust('5 minutes')
        yield* untilTask(id, () => batches.length === 3)
        yield* TestClock.adjust('25 minutes')
        yield* ended('harness_silent')
      }),
    ),
)

it.effect(
  'a sandbox loss cancels an engine call that still awaits a reply',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const lost = yield* Deferred.make<void>()
        yield* runWithFakes(
          [{ type: 'call', name: 'post_update', args: { text: 'waiting' } }],
          {
            places: 1,
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  ended: Effect.as(Deferred.await(lost), {
                    reason: 'killed' as const,
                  }),
                })),
            }),
            replyAfter: Effect.andThen(
              Deferred.succeed(lost, undefined),
              Effect.never,
            ),
          },
        )
        assert.match((yield* ended('could_not_run')).join(), /killed/)
      }),
    ),
)

it.effect(
  'a stalled start reports abandoned cleanup even without a session handle',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const cleaning = yield* Deferred.make<void>()
        const { sessions } = yield* runWithFakes([], {
          places: 1,
          harness: {
            cleanup: Effect.andThen(
              Deferred.succeed(cleaning, undefined),
              Effect.never,
            ),
          },
          adapter: (fake) => ({
            ...fake,
            start: (spec) => Effect.andThen(fake.start(spec), Effect.never),
          }),
        })
        yield* untilTask(id, () => !!sessions.length)
        yield* TestClock.adjust('5 minutes')
        yield* Deferred.await(cleaning)
        yield* TestClock.adjust('15 seconds')
        const notices = yield* ended('could_not_run')
        assert.match(notices[1] ?? '', /session/)
      }),
    ),
)

it.effect('a new event restarts both silence deadlines', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, ended } = yield* queued
      const { sessions, batches } = yield* runWithFakes(
        [say, { type: 'wait', duration: '12 minutes' }, say, { type: 'hang' }],
        { places: 1 },
      )
      yield* untilTask(id, () => !!sessions[0]?.messages.length)
      const received = (type: string) =>
        batches.flatMap((b) => b.events.filter((e) => e.type === type)).length
      // Let the database acknowledge each message before advancing past its warning.
      yield* TestClock.adjust('4 minutes')
      yield* untilTask(id, () => received('agent.message') === 1)
      assert.strictEqual(received('harness.notice'), 0)
      yield* TestClock.adjust('1 minute')
      yield* untilTask(id, () => received('harness.notice') === 1)
      yield* TestClock.adjust('8 minutes')
      yield* untilTask(id, () => received('agent.message') === 2)
      yield* TestClock.adjust('4 minutes')
      yield* untilTask(id, () => received('harness.notice') === 2)
      yield* TestClock.adjust('24 minutes')
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust('1 minute')
      const notices = yield* ended('harness_silent')
      assert.lengthOf(notices, 2)
      assert.match(notices[0] ?? '', /5 min/)
    }),
  ),
)

for (const engine of [true, false])
  it.effect(
    `a pending ${engine ? 'engine' : 'harness'} tool is not silence`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, ended } = yield* queued
          const waiting = yield* Deferred.make<void>()
          const { sessions, batches } = yield* runWithFakes(
            engine
              ? [
                  say,
                  {
                    type: 'call',
                    name: 'post_update',
                    args: { text: 'waiting' },
                  },
                  say,
                  { type: 'hang' },
                ]
              : [
                  {
                    type: 'tool_call',
                    id: '1',
                    kind: 'read',
                    title: 'slow',
                    duration: '32 minutes',
                  },
                  { type: 'hang' },
                ],
            {
              places: 1,
              replyAfter: Effect.andThen(
                Deferred.succeed(waiting, undefined),
                Effect.sleep('32 minutes'),
              ),
            },
          )
          yield* untilTask(id, () => !!sessions[0]?.messages.length)
          if (engine) yield* Deferred.await(waiting)
          yield* TestClock.adjust('31 minutes')
          assert.isFalse(sessions[0]?.ended)
          yield* TestClock.adjust('1 minute')
          yield* untilTask(
            id,
            () =>
              batches
                .flatMap((b) => b.events)
                .filter(
                  (e) => e.type === (engine ? 'agent.message' : 'tool.call'),
                ).length === 2,
          )
          yield* TestClock.adjust('30 minutes')
          assert.lengthOf(yield* ended('harness_silent'), 1)
        }),
      ),
  )
