import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { HarnessError } from '../../src/harness/types.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { SandboxError } from '../../src/sandbox/types.ts'
import { Database } from '../../src/store/database.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { awaiting, firstPrompt } from '../helpers/receipts.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = Effect.gen(function* () {
  const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a plan.
`)
  const { id } = yield* createTask(newTask(project))
  return { id, project, run: yield* queuedRun(id) }
})

const checkAction = Effect.gen(function* () {
  const { project } = yield* applyProcess(`process:
  start: check
  stages:
    check:
      run: check
      environment: docker-node
`)
  const { id } = yield* createTask(newTask(project))
  return { id, project, run: yield* queuedRun(id) }
})

it.effect(
  'stop keeps a timely result but bounds a missing spawn reply on another action',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* checkAction
        const closed = yield* Deferred.make<void>()
        let started = 0
        const { stop, sandboxes } = yield* runWithFakes([], {
          answer: (command) =>
            command === 'check'
              ? {
                  takes: ++started === 1 ? 14_000 : 60_000,
                  result: { count: 7 },
                }
              : {},
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: Effect.fnUntraced(function* (args, options) {
                  const process = yield* sandbox.spawn(args, options)
                  if (started === 2) {
                    yield* Effect.addFinalizer(() =>
                      Deferred.succeed(closed, undefined),
                    )
                    yield* Deferred.await(closed)
                  }
                  return process
                }, Effect.uninterruptible),
              })),
          }),
        })
        yield* untilTask(first.id, () => started === 1)
        const second = yield* createTask(newTask(first.project))
        const other = yield* queuedRun(second.id)
        yield* untilTask(second.id, () => started === 2)
        const stopping = yield* Effect.forkChild(stop, {
          startImmediately: true,
        })
        yield* TestClock.adjust(14_999)
        const db = yield* Database
        assert.isUndefined(stopping.pollUnsafe())
        assert.isFalse(sandboxes[1]?.ended)
        yield* TestClock.adjust(1)
        const released = yield* Deferred.isDone(closed)
        yield* Deferred.succeed(closed, undefined)
        assert.isTrue(released)
        yield* Fiber.join(stopping)
        assert.isTrue(sandboxes[1]?.ended)
        const done = yield* foldTask(db, first.id)
        assert.strictEqual(done.state, 'finished')
        assert.deepInclude(done.runs[first.run], {
          state: 'succeeded',
          result: { ok: true, exit_code: 0, count: 7 },
        })
        assert.deepInclude((yield* foldTask(db, second.id)).runs[other], {
          state: 'failed',
          reason: 'outcome_unknown',
        })
        assert.isTrue(sandboxes[0]?.ended)
      }),
    ),
)

it.effect(
  'stop gives back a replacement while the place pause awaits its report',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, project, run } = yield* plan
        const form = yield* inProcess
        const report = yield* Deferred.make<void>()
        const { sessions, sandboxes, stop } = yield* runWithFakes(
          [
            {
              type: 'call',
              name: 'ask',
              args: { questions: [{ text: 'Which port?' }] },
            },
          ],
          {
            places: 1,
            overrides: {
              pause: (input) =>
                Effect.andThen(Deferred.await(report), form.pause(input)),
            },
          },
        )
        yield* untilTask(id, (t) => t.runs[run]?.state === 'waiting')
        const next = yield* createTask(newTask(project))
        const second = yield* queuedRun(next.id)
        yield* untilTask(
          next.id,
          (t) => t.runs[second]?.state === 'running' && !!sessions[0]?.ended,
        )
        const stopping = yield* Effect.forkChild(stop)
        yield* untilTask(next.id, (t) => t.runs[second]?.state === 'queued')
        assert.isUndefined(stopping.pollUnsafe())
        yield* Deferred.succeed(report, undefined)
        yield* Fiber.join(stopping)
        assert.lengthOf(sandboxes, 1)
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.paused')?.payload,
          { reason: 'place' },
        )
        assert.strictEqual(
          (yield* foldTask(yield* Database, id)).questions[1]?.state,
          'open',
        )
      }),
    ),
)

it.effect(
  'stop interrupts a turn with a result while a second claim awaits its reply',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, project, run } = yield* plan
        const form = yield* inProcess
        const reply = yield* Deferred.make<void>()
        const { sessions, sandboxes, stop } = yield* runWithFakes(
          [
            { type: 'call', name: 'submit_result', args: { result: {} } },
            { type: 'hang' },
          ],
          {
            overrides: {
              claim: (input) =>
                Effect.tap(form.claim(input), (claim) =>
                  claim && claim.run !== run
                    ? Deferred.await(reply)
                    : Effect.void,
                ),
            },
          },
        )
        yield* untilTask(id, (task) => !!task.runs[run]?.result)
        const next = yield* createTask(newTask(project))
        const second = yield* queuedRun(next.id)
        yield* untilTask(next.id, (t) => t.runs[second]?.state === 'running')
        const stopping = yield* Effect.forkChild(stop)
        const concurrent = yield* Effect.forkChild(stop)
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.isUndefined(stopping.pollUnsafe())
        assert.isUndefined(concurrent.pollUnsafe())
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(stopping)
        yield* Fiber.join(concurrent)
        assert.deepInclude(sessions[0], { interrupts: 1, ended: true })
        assert.lengthOf(sandboxes, 1)
        assert.deepInclude(
          (yield* foldTask(yield* Database, next.id)).runs[second],
          { state: 'queued', attempt: 1, lostAttempts: 0 },
        )
      }),
    ),
)

it.effect('stop withdraws a prompt that has not reached a turn', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* plan
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const prompt = firstPrompt(run, 1, { insert })
      const { sessions, stop } = yield* runWithFakes([{ type: 'hang' }], {
        harness: { delivery: prompt.delivery },
      })
      yield* prompt.offered
      assert.strictEqual(yield* Clock.currentTimeMillis, 0, 'prompt offered')
      assert.lengthOf(sessions[0]?.attempts ?? [], 1)
      yield* awaiting(`withdrawal ${run}:1`, stop)
      assert.strictEqual(sessions[0]?.interrupts, 0)
      assert.isTrue(sessions[0]?.ended)
      assert.lengthOf(sessions[0]?.messages ?? [], 0)
      assert.strictEqual(
        (yield* foldTask(yield* Database, id)).runs[run]?.state,
        'queued',
      )
    }),
  ),
)

it.effect('stop gives back a run still waiting for its sandbox', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* plan
      const creating = yield* Deferred.make<void>()
      const { stop } = yield* runWithFakes([], {
        provider: (fake) => ({
          ...fake,
          create: () =>
            Effect.andThen(Deferred.succeed(creating, undefined), Effect.never),
        }),
      })
      yield* Deferred.await(creating)
      const stopping = yield* Effect.forkChild(stop)
      yield* untilTask(id, (t) => t.runs[run]?.state === 'queued')
      yield* Fiber.join(stopping)
    }),
  ),
)

it.effect.each(['plain', 'with comments'])(
  'a late prompt failure cannot cut short the stop of a stuck turn: %s',
  (kind) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* plan
        const receipt = yield* Deferred.make<never, HarnessError>()
        const { sessions, batches, sandboxes, stop } = yield* runWithFakes(
          [{ type: 'say', text: 'Working.' }, { type: 'stuck' }],
          {
            answer: () => ({ takes: 3000 }),
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  send: (message, key) =>
                    Effect.andThen(
                      session.send(message, key),
                      Deferred.await(receipt),
                    ),
                })),
            }),
          },
        )
        if (kind === 'with comments') {
          yield* untilTask(id, () => sandboxes.length > 0)
          for (const text of ['First.', 'Second.'])
            yield* commentTask({
              task: id,
              actor: alice,
              writer: 'person',
              text,
            })
        }
        yield* untilTask(id, () =>
          batches.some((batch) =>
            batch.events.some((e) => e.type === 'agent.message'),
          ),
        )
        if (kind === 'with comments')
          assert.match(
            sessions[0]?.messages[0] ?? '',
            /First\.[\s\S]+Second\.$/,
          )
        const stopping = yield* Effect.forkChild(stop, {
          startImmediately: true,
        })
        yield* TestClock.adjust(1000)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        yield* Deferred.fail(
          receipt,
          new HarnessError({
            reason: 'protocol',
            message: 'Bad receipt.',
            cause: undefined,
          }),
        )
        yield* TestClock.adjust(13999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        yield* Fiber.join(stopping)
        assert.strictEqual(
          (yield* foldTask(yield* Database, id)).runs[run]?.reason,
          'interrupt_timeout',
        )
      }),
    ),
)

for (const kept of [false, true])
  it.effect(
    `stop forces a stuck turn to end with ${kept ? 'a result' : 'interrupt_timeout'}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run } = yield* plan
          const submit = {
            type: 'call',
            name: 'submit_result',
            args: { result: {} },
          } as const
          const { sessions, stop } = yield* runWithFakes([
            ...(kept ? [submit] : []),
            { type: 'stuck' },
          ])
          yield* untilTask(id, (task) =>
            kept ? !!task.runs[run]?.result : !!sessions[0]?.messages.length,
          )
          const stopping = yield* Effect.forkChild(stop, {
            startImmediately: true,
          })
          yield* TestClock.adjust(14999)
          assert.strictEqual(sessions[0]?.interrupts, 1)
          assert.isFalse(sessions[0]?.ended)
          yield* TestClock.adjust(1)
          yield* Fiber.join(stopping)
          assert.isTrue(sessions[0]?.ended)
          const task = yield* foldTask(yield* Database, id)
          if (kept) {
            assert.strictEqual(task.state, 'finished')
            assert.strictEqual(task.runs[run]?.state, 'succeeded')
          } else
            assert.deepInclude(task, {
              state: 'needs_decision',
              reason: 'run_failed:interrupt_timeout',
            })
          const notice = (yield* eventsOf(id)).find(
            (e) => e.type === 'harness.notice',
          )
          assert.match(JSON.stringify(notice?.payload), /interrupt.*process/)
        }),
      ),
  )

it.effect(
  'stop leaves a waiting question open and its answer queues the run',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* plan
        const { sessions, stop } = yield* runWithFakes([
          {
            type: 'call',
            name: 'ask',
            args: { questions: [{ text: 'Which port?' }] },
          },
        ])
        yield* untilTask(id, (t) => t.runs[run]?.state === 'waiting')
        yield* TestClock.adjust(1000)
        yield* stop
        assert.deepInclude(sessions[0], { ended: true, interrupts: 0 })
        const db = yield* Database
        const task = yield* foldTask(db, id)
        assert.strictEqual(task.runs[run]?.state, 'paused')
        assert.strictEqual(task.questions[1]?.state, 'open')
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.paused')?.payload,
          { reason: 'released' },
        )
        yield* answerQuestion({
          task: id,
          writer: 'person',
          actor: alice,
          question: 1,
          text: '8080',
        })
        assert.strictEqual((yield* foldTask(db, id)).runs[run]?.state, 'queued')
      }),
    ),
)

it.effect('stop during result file creation never launches the action', () =>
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
      const writing = yield* Deferred.make<void>()
      const { sandboxes, stop } = yield* runWithFakes([], {
        provider: (fake) => ({
          ...fake,
          create: (spec) =>
            Effect.map(fake.create(spec), (sandbox) => ({
              ...sandbox,
              writeFile: (path, bytes) =>
                !path.endsWith('/result.json')
                  ? sandbox.writeFile(path, bytes)
                  : Effect.andThen(
                      Deferred.succeed(writing, undefined),
                      Effect.delay(sandbox.writeFile(path, bytes), 1000),
                    ),
            })),
        }),
      })
      yield* Deferred.await(writing)
      const stopping = yield* Effect.forkChild(stop)
      yield* TestClock.adjust(1500)
      yield* Fiber.join(stopping)
      assert.isFalse(
        sandboxes[0]?.commands.some((c) => c.command[2] === 'npm test'),
      )
      assert.strictEqual(
        (yield* foldTask(yield* Database, id)).runs[run]?.state,
        'queued',
      )
    }),
  ),
)

for (const command of ['npm ci', 'git fetch origin'])
  it.effect.each(['agent', 'action'])(
    `stop ends ${command} for an %s and flushes its output before give-back`,
    (kind) =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run } = yield* kind === 'agent' ? plan : checkAction
          const { sessions, sandboxes, stop } = yield* runWithFakes([], {
            answer: (name) =>
              name === command
                ? { takes: '5 minutes', stdout: 'preparing\n', stderr: 'wait' }
                : {},
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  spawn: (args, options) =>
                    Effect.map(sandbox.spawn(args, options), (process) => {
                      const eof = Stream.drain(
                        Stream.fromEffect(Effect.result(process.end)),
                      )
                      return {
                        ...process,
                        stdout: Stream.concat(process.stdout, eof),
                        stderr: Stream.concat(
                          process.stderr,
                          args[2] === command
                            ? Stream.concat(
                                eof,
                                Stream.fail(
                                  new SandboxError({
                                    reason: 'ended',
                                    message: 'Command pipe closed.',
                                    cause: undefined,
                                  }),
                                ),
                              )
                            : eof,
                        ),
                      }
                    }),
                })),
            }),
          })
          yield* untilTask(
            id,
            () => sandboxes[0]?.commands.at(-1)?.command[2] === command,
          )
          yield* stop
          assert.isTrue(sandboxes[0]?.ended)
          assert.lengthOf(sessions, 0)
          assert.deepInclude((yield* foldTask(yield* Database, id)).runs[run], {
            state: 'queued',
            lostAttempts: 0,
          })
          const events = yield* eventsOf(id)
          assert.strictEqual(events.at(-1)?.type, 'run.released')
          const output = events.filter((e) => e.type === 'setup.output')
          const phase = command === 'npm ci' ? 'setup' : 'start'
          assert.sameDeepMembers(
            output.map((e) => e.payload),
            [
              { phase, command, stream: 'out', text: 'preparing\n' },
              { phase, command, stream: 'error', text: 'wait' },
            ],
          )
        }),
      ),
  )

it.effect(
  'stop flushes the turn and waits for give-back without reclaiming',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* plan
        const overrides = yield* losing(yield* inProcess, [
          { call: 'giveBack', when: 'before' },
        ])
        const prompt = firstPrompt(run, 1)
        const reporting = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const renewed = yield* Deferred.make<void>()
        const lost = yield* Deferred.make<void>()
        let pastLease = false
        let reports = 0
        let closedAtAppend: boolean | undefined
        const { sessions, sandboxes, stop, beats } = yield* runWithFakes(
          [
            {
              type: 'tool_call',
              id: 'a',
              kind: 'read',
              title: 'first',
              startOnly: true,
            },
            { type: 'hang' },
          ],
          {
            adapter: prompt.adapter,
            overrides: {
              ...overrides,
              heartbeat: (beat) =>
                Effect.gen(function* () {
                  // Why: a late reply to the prior heartbeat must not count.
                  const sentAfterLease = pastLease
                  const replies = yield* overrides.heartbeat(beat)
                  if (
                    sentAfterLease &&
                    replies.some(
                      (r) => r.run === run && r.attempt === 1 && r.alive,
                    )
                  )
                    yield* Deferred.succeed(renewed, undefined)
                  return replies
                }),
              giveBack: (report) =>
                Effect.gen(function* () {
                  if (report.run !== run || report.attempt !== 1)
                    return yield* overrides.giveBack(report)
                  reports++
                  yield* Deferred.succeed(reporting, undefined)
                  yield* Deferred.await(release)
                  return yield* overrides
                    .giveBack(report)
                    .pipe(
                      Effect.tapErrorTag('NoAnswerError', () =>
                        Deferred.succeed(lost, undefined),
                      ),
                    )
                }),
              append: (batch) =>
                Effect.suspend(() => {
                  if (batch.events.some((e) => e.type === 'tool.call'))
                    closedAtAppend = sessions[0]?.ended
                  return overrides.append(batch)
                }),
            },
          },
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* prompt.accepted
        assert.strictEqual(yield* Clock.currentTimeMillis, 0, 'prompt accepted')
        const stopping = yield* Effect.forkChild(stop)
        yield* awaiting(`give-back ${run}:1`, Deferred.await(reporting))
        assert.isTrue(sandboxes[0]?.ended)
        assert.strictEqual(
          yield* Clock.currentTimeMillis,
          0,
          'give-back blocked',
        )
        // Finish the in-flight heartbeat before starting one past the lease.
        yield* TestClock.adjust(65_000)
        const prior = beats.at(-1)
        pastLease = true
        assert.isDefined(prior)
        assert.deepInclude(prior.attempts[0], { run, attempt: 1 })
        yield* awaiting(`heartbeat ${run}:1`, prior.settled)
        yield* TestClock.adjust(1000)
        yield* awaiting(`lease renewal ${run}:1`, Deferred.await(renewed))
        assert.isUndefined(stopping.pollUnsafe())
        yield* Deferred.succeed(release, undefined)
        yield* awaiting(`lost give-back ${run}:1`, Deferred.await(lost))
        yield* TestClock.adjust(999)
        assert.strictEqual(reports, 1)
        yield* TestClock.adjust(1)
        yield* awaiting(`stop ${run}:1`, Fiber.join(stopping))
        assert.strictEqual(reports, 2)
        assert.isFalse(closedAtAppend)
        yield* stop
        yield* TestClock.adjust(3000)
        assert.lengthOf(sessions, 1)
        assert.deepInclude(sessions[0], { interrupts: 1, ended: true })
        const task = yield* foldTask(yield* Database, id)
        assert.deepInclude(task.runs[run], {
          state: 'queued',
          lostAttempts: 0,
          attempt: 1,
        })
        assert.deepStrictEqual(
          (yield* eventsOf(id)).map((e) => e.type).slice(-2),
          ['tool.call', 'run.released'],
        )
      }),
    ),
)
