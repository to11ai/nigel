import { assert, it } from '@effect/vitest'
import {
  Clock,
  Deferred,
  Effect,
  Metric,
  Queue,
  Scheduler,
  Sink,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import type { SessionRecord } from '../../src/harness/fake.ts'
import { HarnessError, HarnessStartError } from '../../src/harness/types.ts'
import { inProcess, losing, type RunnerForm } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import type { Claim } from '../../src/runs/claim.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { SandboxError } from '../../src/sandbox/types.ts'
import { canonicalLimits } from '../../src/store/canonical.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask, queuedRun } from '../helpers/engine.ts'
import { applyTimedProcess, awaitTask } from '../helpers/execution.ts'
import { awaiting, firstPrompt } from '../helpers/receipts.ts'
import { testRunner, withStore } from '../helpers/store.ts'
import { runWithFakes } from './scenario.ts'

const receipts = Effect.gen(function* () {
  const api = yield* inProcess
  const events = yield* Queue.unbounded<string>()
  const append: RunnerForm['append'] = (batch) =>
    Effect.tap(api.append(batch), () =>
      Effect.sync(() => {
        for (const event of batch.events)
          if (event.type !== 'run.tools') Queue.offerUnsafe(events, event.type)
      }),
    )
  return {
    append,
    received: (type: string) =>
      Effect.map(Queue.take(events), (event) =>
        assert.strictEqual(event, type),
      ),
  }
})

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
    const task = yield* awaitTask(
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

const retryPrompt = Effect.fnUntraced(function* (run: string) {
  const api = yield* inProcess
  const prompt = firstPrompt(run, 2)
  const request = yield* Deferred.make<Claim>()
  const due = yield* Deferred.make<void>()
  const reported = yield* Deferred.make<void>()
  const end: RunnerForm['end'] = (input) =>
    Effect.tap(api.end(input), () => Deferred.succeed(reported, undefined))
  // Why hold the next claim: a late empty reply can skip the runner's
  // next tick. Check eligibility independently of the claim schedule.
  const claim: RunnerForm['claim'] = (input) =>
    Effect.gen(function* () {
      if (!(yield* Deferred.succeed(request, input))) yield* Deferred.await(due)
      return yield* api.claim(input)
    })
  const check = Effect.fnUntraced(function* (
    sessions: readonly SessionRecord[],
  ) {
    yield* awaiting(`end reply ${run}:1`, Deferred.await(reported))
    const input = yield* Deferred.await(request)
    yield* TestClock.adjust(9999)
    assert.isUndefined(yield* api.claim(input))
    assert.lengthOf(sessions, 1)
    yield* TestClock.adjust(1)
    yield* Deferred.succeed(due, undefined)
    yield* prompt.accepted
    assert.include(sessions[1]?.messages[0] ?? '', 'unfinished read')
  })
  return { overrides: { claim, end }, adapter: prompt.adapter, check }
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
                  ended: Effect.as(Deferred.await(lost), {
                    reason: 'killed' as const,
                  }),
                })),
            }),
          },
        )
        yield* Deferred.await(lost)
        const task = yield* awaitTask(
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
      const task = yield* awaitTask(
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
          const { run, ended } = yield* queued
          const retry = yield* retryPrompt(run)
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
              ? {
                  places: 1,
                  adapter: retry.adapter,
                  overrides: retry.overrides,
                }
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
          if (reason === 'harness_gone' && source === 'stream')
            yield* retry.check(sessions)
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
                ended: Effect.as(Deferred.await(lost), {
                  reason: 'out_of_memory' as const,
                }),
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
          const running = yield* Deferred.make<void>()
          const { sessions, sandboxes } = yield* runWithFakes([], {
            places: 1,
            answer: (name) => {
              if (name !== command) return {}
              Deferred.doneUnsafe(running, Effect.void)
              return { takes: '31 minutes' }
            },
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  ended: Effect.as(Deferred.await(running), {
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
        const publishing = yield* Deferred.make<void>()
        const { sandboxes } = yield* runWithFakes([], {
          answer: (name) => {
            if (name !== 'publish') return {}
            Deferred.doneUnsafe(publishing, Effect.void)
            return { takes: '1 minute' }
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                ended:
                  loss === 'sandbox loss'
                    ? Effect.as(Deferred.await(publishing), {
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
        const task = yield* awaitTask(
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
      const spawning = yield* Deferred.make<void>()
      yield* runWithFakes([], {
        answer: (name) => {
          if (name !== 'publish') return {}
          Deferred.doneUnsafe(spawning, Effect.void)
          return {
            takes: 100,
            end: { kind: 'not_started', detail: 'no pipes' },
          }
        },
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
      yield* Deferred.await(spawning)
      yield* TestClock.adjust(100)
      const task = yield* awaitTask(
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
        const task = yield* awaitTask(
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
        const observed = yield* Deferred.make<void>()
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
                ended: Effect.as(
                  Effect.andThen(
                    Deferred.await(lost),
                    Deferred.succeed(observed, undefined),
                  ),
                  {
                    reason: 'killed' as const,
                  },
                ),
              })),
          }),
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(lost, undefined)
                yield* Deferred.await(observed)
                return yield* form.append(batch)
              }),
          },
        })
        const task = yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
        )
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
      const { run, ended } = yield* queued
      const lost = yield* Deferred.make<void>()
      const retry = yield* retryPrompt(run)
      const { append, received } = yield* receipts
      const { sessions, turn } = yield* runWithFakes(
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
          adapter: retry.adapter,
          overrides: { append, ...retry.overrides },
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
      yield* turn(1)
      yield* TestClock.adjust(500)
      yield* received('tool.call')
      yield* Deferred.succeed(lost, undefined)
      assert.match((yield* ended('could_not_run')).join(), /killed/)
      yield* retry.check(sessions)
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
        const { ended } = yield* queued
        const started = yield* Deferred.make<void>()
        const { sessions } = yield* runWithFakes([], {
          server: yield* ToolServer.http,
          adapter: (fake) => ({
            ...fake,
            engineTools: 'http',
            start: (spec) =>
              Effect.tap(fake.start(spec), () =>
                Deferred.succeed(started, undefined),
              ),
          }),
        })
        yield* Deferred.await(started)
        yield* TestClock.adjust(299_999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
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
        // Why sort: each claim picks the lowest remaining task id.
        for (const [index, id] of tasks
          .map((task) => task.id)
          .sort()
          .entries()) {
          const run = yield* queuedRun(id)
          if (index)
            yield* /* virtual timer: next scheduled claim */ TestClock.adjust(
              1000,
            )
          yield* awaitTask(
            id,
            (task) =>
              task.runs[run]?.attempt === 1 &&
              task.runs[run]?.state === 'failed' &&
              task.reason === 'run_failed:quota',
          )
        }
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
        const { ended } = yield* queued
        const { turn } = yield* runWithFakes([
          { type: 'wait', duration: first },
          say,
          say,
          { type: 'wait', duration: total - first },
          { type: 'stop', reason: 'quota' },
        ])
        // Why: timing starts at dispatch, but the fake starts waiting at receipt.
        yield* turn(1)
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
            /* virtual timer: stagger the two startup endpoints */ Effect.sleep(
              operation === first ? 300 : 800,
            ),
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
        yield* TestClock.adjust(800)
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
      const { ended } = yield* queued
      const starting = yield* Deferred.make<void>()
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
          start: () =>
            Effect.andThen(Deferred.succeed(starting, undefined), Effect.never),
        }),
        connected: Deferred.await(ready),
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 5))
      yield* Deferred.await(starting)
      yield* TestClock.adjust(299_999)
      assert.isFalse(sandboxes[0]?.ended)
      yield* TestClock.adjust(1)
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
        const { ended } = yield* queued
        const starting = yield* Deferred.make<void>()
        const cleaning = yield* Deferred.make<void>()
        const discovery = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* runWithFakes([], {
          places: 1,
          adapter: (fake) => ({
            ...fake,
            engineTools: 'http',
            start: () =>
              Effect.onInterrupt(
                Effect.andThen(
                  Deferred.succeed(starting, undefined),
                  Effect.never,
                ),
                () =>
                  Effect.andThen(
                    Deferred.succeed(cleaning, undefined),
                    Deferred.await(release),
                  ),
              ),
          }),
          connected: Deferred.await(discovery),
        })
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Deferred.await(starting)
        yield* TestClock.adjust(299_999)
        assert.isFalse(yield* Deferred.isDone(cleaning))
        yield* TestClock.adjust(1)
        yield* Deferred.await(cleaning)
        yield* TestClock.adjust(1000)
        yield* Deferred.succeed(discovery, undefined)
        yield* TestClock.adjust(1000)
        yield* Deferred.succeed(release, undefined)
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
          const { ended } = yield* queued
          const starting = yield* Deferred.make<void>()
          const { sessions, sandboxes } = yield* runWithFakes([], {
            places: 1,
            adapter: (fake) => ({
              ...fake,
              engineTools: 'http',
              start: (spec) =>
                Effect.andThen(
                  Effect.andThen(
                    Deferred.succeed(starting, undefined),
                    stalled
                      ? Effect.never
                      : /* virtual timer: slow adapter startup */ Effect.sleep(
                          '4 minutes',
                        ),
                  ),
                  fake.start(spec),
                ),
            }),
            connected:
              /* virtual timer: discovery on either side of startup expiry */ Effect.sleep(
                stalled ? '2 minutes' : '6 minutes',
              ),
          })
          yield* Deferred.await(starting)
          yield* TestClock.adjust(299_999)
          assert.isFalse(sandboxes[0]?.ended)
          yield* TestClock.adjust(1)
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
        const sending = yield* Deferred.make<void>()
        const refuse = yield* Deferred.make<void>()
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
                        Effect.andThen(
                          Deferred.succeed(sending, undefined),
                          Deferred.await(refuse),
                        ),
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
        yield* Deferred.await(sending)
        yield* Deferred.succeed(refuse, undefined)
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
        const { ended } = yield* queued
        const { turn, sessions } = yield* runWithFakes((turn) =>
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
        yield* turn(1)
        yield* TestClock.adjust('11 minutes')
        yield* turn(2)
        yield* TestClock.adjust(299_999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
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
        const writing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { turn } = yield* runWithFakes(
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
                  ? Effect.andThen(
                      Effect.andThen(
                        Deferred.succeed(writing, undefined),
                        Deferred.await(release),
                      ),
                      form.append(batch),
                    )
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
                          /* virtual timer: fail after the confirming idle */ Effect.delay(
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
        yield* turn(1)
        yield* turn(2)
        yield* TestClock.adjust(800)
        yield* Deferred.await(writing)
        yield* TestClock.adjust(200)
        yield* Deferred.succeed(release, undefined)
        yield* TestClock.adjust(1800)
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
      const { ended } = yield* queued
      const { turn } = yield* runWithFakes(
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
      yield* turn(1)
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
        const { ended } = yield* queued
        const connecting = yield* Deferred.make<void>()
        const { sessions, turn } = yield* runWithFakes([{ type: 'hang' }], {
          places: 1,
          adapter: (fake) => ({ ...fake, engineTools: 'http' }),
          connected: Effect.andThen(
            Deferred.succeed(connecting, undefined),
            /* virtual timer: slow HTTP discovery */ Effect.sleep('4 minutes'),
          ),
        })
        yield* Deferred.await(connecting)
        yield* TestClock.adjust(239_999)
        assert.isEmpty(sessions[0]?.messages)
        yield* TestClock.adjust(1)
        yield* turn(1)
        yield* TestClock.adjust(299_999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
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

// Why: the runner detaches an overdue close. Join the fake's last finalizer
// before leaving the test, including on an interrupted assertion.
const stalledClose = Effect.gen(function* () {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const closed = yield* Deferred.make<void>()
  return {
    track: Effect.addFinalizer(() => Deferred.succeed(closed, undefined)),
    cleanup: Effect.andThen(
      Deferred.succeed(started, undefined),
      Deferred.await(release),
    ),
    started,
    finish: Effect.gen(function* () {
      yield* Deferred.succeed(release, undefined)
      if (yield* Deferred.isDone(started)) yield* Deferred.await(closed)
    }),
  }
})

it.effect(
  'abandoned cleanups each leave one notice without changing the outcome',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, ended } = yield* queued
        const session = yield* stalledClose
        const sandbox = yield* stalledClose
        yield* runWithFakes([{ type: 'stop', reason: 'quota' }], {
          places: 1,
          adapter: (fake) => ({
            ...fake,
            start: (spec) => Effect.andThen(session.track, fake.start(spec)),
          }),
          provider: (fake) => ({
            ...fake,
            create: (spec) => Effect.andThen(sandbox.track, fake.create(spec)),
          }),
          harness: { cleanup: session.cleanup },
          sandboxCleanup: sandbox.cleanup,
        })
        yield* Effect.addFinalizer(() => sandbox.finish)
        yield* Effect.addFinalizer(() => session.finish)
        yield* Deferred.await(session.started)
        yield* TestClock.adjust(14_999)
        assert.isFalse(yield* Deferred.isDone(sandbox.started))
        yield* TestClock.adjust(1)
        yield* Deferred.await(sandbox.started)
        yield* TestClock.adjust(14_999)
        assert.isFalse(
          (yield* Metric.snapshot).some(
            (m) => m.attributes?.operation === 'sandbox_cleanup',
          ),
        )
        yield* TestClock.adjust(1)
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
      const { ended } = yield* queued
      const form = yield* inProcess
      const flushing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const answered = yield* Deferred.make<void>()
      const calling = yield* Deferred.make<void>()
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
                    yield* Deferred.succeed(calling, undefined)
                    yield* spec.tools.call('post_update', { text: 'waiting' })
                    yield* Deferred.succeed(answered, undefined)
                  }),
                ),
              ),
          }),
        },
      )
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      yield* Deferred.await(calling)
      yield* TestClock.adjust('31 minutes')
      assert.isFalse(sessions[0]?.ended)
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(answered)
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
        yield* Deferred.await(committed)
        yield* TestClock.adjust(1000)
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
      const { ended } = yield* queued
      let args: unknown = null
      for (let i = 0; i <= canonicalLimits.nesting; i++) args = [args]
      const { turn } = yield* runWithFakes(
        [
          { type: 'wait', duration: '4 minutes' },
          { type: 'call', name: 'post_update', args },
          { type: 'wait', duration: '2 minutes' },
          { type: 'stop', reason: 'quota' },
        ],
        { places: 1 },
      )
      yield* turn(1)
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
        const { ended } = yield* queued
        const { append, received } = yield* receipts
        const release = yield* Deferred.make<void>()
        const { turn } = yield* runWithFakes(
          [
            say,
            { type: 'wait', duration: '31 minutes' },
            { type: 'stop', reason: 'quota' },
          ],
          {
            places: 1,
            overrides: {
              append: (batch) =>
                Effect.tap(append(batch), () =>
                  batch.events.some((e) => e.type === 'harness.notice')
                    ? Deferred.await(release)
                    : Effect.void,
                ),
            },
          },
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* turn(1)
        yield* TestClock.adjust(500)
        yield* received('agent.message')
        yield* TestClock.adjust(299_500)
        yield* received('harness.notice')
        yield* TestClock.adjust('27 minutes')
        yield* Deferred.succeed(release, undefined)
        assert.lengthOf(yield* ended('harness_silent'), 1)
      }),
    ),
)

it.effect(
  'a late event cannot beat an expired silence deadline between batches',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { ended } = yield* queued
        const { append, received } = yield* receipts
        const { turn, sessions } = yield* runWithFakes(
          [
            { type: 'wait', duration: 125 },
            say,
            { type: 'wait', duration: 1_800_001 },
            { type: 'stop', reason: 'quota' },
          ],
          { places: 1, overrides: { append } },
        )
        yield* turn(1)
        yield* TestClock.adjust(500)
        yield* received('agent.message')
        yield* TestClock.adjust(299_625)
        yield* received('harness.notice')
        yield* TestClock.adjust(1_499_999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        assert.isTrue(sessions[0]?.ended)
        yield* TestClock.adjust(1)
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
        const { ended } = yield* queued
        const session = yield* stalledClose
        const started = yield* Deferred.make<void>()
        const { sandboxes } = yield* runWithFakes([], {
          places: 1,
          harness: { cleanup: session.cleanup },
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.gen(function* () {
                yield* session.track
                yield* fake.start(spec)
                yield* Deferred.succeed(started, undefined)
                return yield* Effect.never
              }),
          }),
        })
        yield* Effect.addFinalizer(() => session.finish)
        yield* Deferred.await(started)
        yield* TestClock.adjust(299_999)
        assert.isFalse(yield* Deferred.isDone(session.started))
        yield* TestClock.adjust(1)
        yield* Deferred.await(session.started)
        yield* TestClock.adjust(14_999)
        assert.isFalse(sandboxes[0]?.ended)
        yield* TestClock.adjust(1)
        const notices = yield* ended('could_not_run')
        assert.match(notices[1] ?? '', /session/)
      }),
    ),
)

it.effect('a new event restarts both silence deadlines', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { ended } = yield* queued
      const { append, received } = yield* receipts
      const warnings: number[] = []
      const { turn, sessions } = yield* runWithFakes(
        [say, { type: 'wait', duration: '12 minutes' }, say, { type: 'hang' }],
        {
          places: 1,
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                // Why record dispatch: a database reply can arrive after the deadline.
                if (batch.events.some((e) => e.type === 'harness.notice'))
                  warnings.push(yield* Clock.currentTimeMillis)
                return yield* append(batch)
              }),
          },
        },
      )
      yield* turn(1)
      for (const prior of [0, 1]) {
        if (prior)
          yield* /* virtual timer: second message at minute twelve */ TestClock.adjust(
            '7 minutes',
          )
        yield* /* virtual timer: flush the message batch */ TestClock.adjust(
          500,
        )
        yield* received('agent.message')
        yield* /* virtual timer: one millisecond before the silence notice */ TestClock.adjust(
          299_499,
        )
        assert.lengthOf(warnings, prior)
        yield* /* virtual timer: five minutes of silence */ TestClock.adjust(1)
        yield* received('harness.notice')
        assert.strictEqual(warnings[prior], prior === 0 ? 300_000 : 1_020_000)
      }
      yield* TestClock.adjust(1_499_999)
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust(1)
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
          const { ended } = yield* queued
          const { append, received } = yield* receipts
          const waiting = yield* Deferred.make<void>()
          const api = yield* inProcess
          const replied = yield* Deferred.make<void>()
          const { sessions, turn } = yield* runWithFakes(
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
              overrides: {
                append,
                callTool: (input) =>
                  Effect.tap(api.callTool(input), () =>
                    Deferred.succeed(replied, undefined),
                  ),
              },
              replyAfter: Effect.andThen(
                Deferred.succeed(waiting, undefined),
                /* virtual timer: tool outlasts the silence limit */ Effect.sleep(
                  '32 minutes',
                ),
              ),
            },
          )
          yield* turn(1)
          if (engine) yield* Deferred.await(waiting)
          else yield* TestClock.adjust(500)
          const event = engine ? 'agent.message' : 'tool.call'
          yield* received(event)
          yield* TestClock.adjust(engine ? 1_860_000 : 1_859_500)
          assert.isFalse(sessions[0]?.ended)
          yield* TestClock.adjust('1 minute')
          if (engine) yield* Deferred.await(replied)
          yield* TestClock.adjust(500)
          yield* received(event)
          yield* TestClock.adjust(299_500)
          yield* received('harness.notice')
          yield* TestClock.adjust(1_499_999)
          assert.isFalse(sessions[0]?.ended)
          yield* TestClock.adjust(1)
          assert.lengthOf(yield* ended('harness_silent'), 1)
        }),
      ),
  )
