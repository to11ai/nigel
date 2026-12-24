import { gunzipSync } from 'node:zlib'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Metric, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import type { FoldedTask } from '../../src/engine/fold.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { SessionRecord, Step } from '../../src/harness/fake.ts'
import { type HarnessAdapter, HarnessError } from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { memoryTranscripts } from '../../src/runner/transcripts.ts'
import { eventsOf, newTask, queuedRun } from '../helpers/engine.ts'
import { applyTimedProcess, awaitTask } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { alice, withStore } from '../helpers/store.ts'
import { clearCheckpoint, mark, observed } from '../helpers/timing.ts'
import { runWithFakes, waitingQuestion } from './scenario.ts'

const redirect = Effect.gen(function* () {
  const interrupted = yield* Deferred.make<void>()
  const joined = yield* Deferred.make<void>()
  const reply = yield* Deferred.make<void>()
  const adapter = (fake: HarnessAdapter): HarnessAdapter => ({
    ...fake,
    start: (spec) =>
      Effect.map(fake.start(spec), (session) => ({
        ...session,
        send: (text, key) =>
          Effect.tap(session.send(text, key), (way) =>
            way === 'during_turn'
              ? Effect.andThen(
                  Deferred.succeed(joined, undefined),
                  Deferred.await(reply),
                )
              : Effect.void,
          ),
        interrupt: () =>
          Effect.tap(session.interrupt(), () =>
            Deferred.succeed(interrupted, undefined),
          ),
      })),
  })
  return {
    adapter,
    interrupted: Deferred.await(interrupted),
    joined: Deferred.await(joined),
    reply: Deferred.succeed(reply, undefined),
  }
})

const holdCleanup = Effect.gen(function* () {
  const closing = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  return {
    cleanup: Effect.andThen(
      Deferred.succeed(closing, undefined),
      Deferred.await(release),
    ),
    closing,
    release: Deferred.succeed(release, undefined),
  }
})

const checkDeadline = Effect.fnUntraced(function* (
  session: SessionRecord | undefined,
  activeMs: number,
  expectedInterrupts = 1,
) {
  yield* TestClock.adjust(4999 - activeMs)
  assert.isFalse(session?.ended, 'session open before the budget deadline')
  assert.strictEqual(session?.interrupts, 0, 'before the budget deadline')
  yield* TestClock.adjust(1)
  assert.strictEqual(
    session?.interrupts,
    expectedInterrupts,
    'at the budget deadline',
  )
})

const expireInterrupt = Effect.fnUntraced(function* (
  session: SessionRecord | undefined,
) {
  yield* TestClock.adjust(14_999)
  assert.isFalse(session?.ended, 'before the interrupt deadline')
  yield* TestClock.adjust(1)
})

const plan = Effect.fnUntraced(function* (budget = '5s') {
  const { project } = yield* applyTimedProcess(
    budget,
    `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
`,
  )
  const { id } = yield* createTask(newTask(project))
  const run = yield* queuedRun(id)
  const ended = (t: FoldedTask) =>
    t.runs[run]?.attempt === 1 &&
    t.runs[run]?.state !== 'running' &&
    t.runs[run]?.state !== 'waiting'
  return { id, run, ended, end: awaitTask(id, ended) }
})

const submit = (plan: string) =>
  ({
    type: 'call',
    name: 'submit_result',
    args: { result: { plan } },
  }) as const

it.effect('a failed redirect checks the remaining budget after cleanup', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run, end } = yield* plan()
      const hold = yield* holdCleanup
      const { turn } = yield* runWithFakes([{ type: 'hang' }], {
        harness: { interrupt: false },
        cleanup: hold.cleanup,
      })
      yield* Effect.addFinalizer(() => hold.release)
      yield* turn(1)
      yield* redirectTask({
        run,
        task: id,
        writer: 'person',
        actor: alice,
        text: 'Change direction.',
      })
      yield* TestClock.adjust(1000)
      yield* Deferred.await(hold.closing)
      yield* TestClock.adjust(4000)
      yield* hold.release
      const task = yield* end
      assert.strictEqual(task.reason, 'run_failed:budget_time')
      assert.strictEqual(task.runs[run]?.giveBacks, 0)
      assert.notMatch(JSON.stringify(yield* eventsOf(id)), /starts again/)
    }),
  ),
)

it.effect.each(['receipt', 'interrupt'])(
  'a redirect with a pending comment checks the budget after cleanup: missing %s',
  (missing) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan('20s')
        const control = yield* redirect
        const hold = yield* holdCleanup
        const { sessions, turn } = yield* runWithFakes(
          [{ type: missing === 'receipt' ? 'hang' : 'stuck' }],
          {
            injectMidTurn: true,
            adapter: control.adapter,
            cleanup: hold.cleanup,
          },
        )
        yield* Effect.addFinalizer(() => hold.release)
        yield* turn(1)
        yield* commentTask({
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Pending.',
        })
        yield* TestClock.adjust(1000)
        yield* control.joined
        assert.lengthOf(sessions[0]?.joined ?? [], 1)
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Change direction.',
        })
        yield* TestClock.adjust(1000)
        yield* control.interrupted
        if (missing === 'interrupt') yield* control.reply
        yield* TestClock.adjust(14_999)
        assert.isFalse(yield* Deferred.isDone(hold.closing))
        yield* TestClock.adjust(1)
        yield* Deferred.await(hold.closing)
        yield* TestClock.adjust(3000)
        yield* hold.release
        const task = yield* end
        assert.strictEqual(task.reason, 'run_failed:budget_time')
        assert.strictEqual(task.runs[run]?.giveBacks, 0)
        const notices = JSON.stringify(
          (yield* eventsOf(id)).filter((e) => e.type === 'harness.notice'),
        )
        assert.match(
          notices,
          missing === 'receipt'
            ? /pending comment/
            : /did not end after the interrupt/,
        )
        assert.notMatch(notices, /starts again/)
      }),
    ),
)

it.effect('a limit during a stuck redirect prevents a give-back', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run, end } = yield* plan()
      const control = yield* redirect
      const { sessions } = yield* runWithFakes(
        [submit('old'), { type: 'stuck' }],
        { adapter: control.adapter },
      )
      yield* awaitTask(
        id,
        (t) => t.runs[run]?.attempt === 1 && !!t.runs[run]?.result,
      )
      yield* redirectTask({
        run,
        task: id,
        writer: 'person',
        actor: alice,
        text: 'Change direction.',
      })
      yield* TestClock.adjust(1000)
      yield* control.interrupted
      yield* expireInterrupt(sessions[0])
      const task = yield* end
      assert.strictEqual(task.reason, 'run_failed:budget_time')
      assert.strictEqual(task.runs[run]?.giveBacks, 0)
      const notices = (yield* eventsOf(id)).filter(
        (e) => e.type === 'harness.notice',
      )
      assert.match(JSON.stringify(notices), /did not end after the interrupt/)
      assert.notMatch(JSON.stringify(notices), /starts again/)
    }),
  ),
)

it.effect.each([0, 1400])(
  'the budget spans both turns but excludes the wait for an answer: %i ms cleanup',
  (cleanup) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan()
        const api = yield* inProcess
        const answered = yield* Deferred.make<void>()
        const reported = yield* Deferred.make<void>()
        const question = yield* waitingQuestion(id, run)
        const hold = yield* holdCleanup
        const replies = yield* Queue.unbounded<string>()
        const { sessions, turn } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'wait', duration: 2000 },
                  {
                    type: 'call',
                    name: 'ask',
                    args: { questions: [{ text: 'Which port?' }] },
                  },
                ]
              : [submit('8080'), { type: 'hang' }],
          {
            adapter: question.adapter,
            overrides: {
              end: (input) =>
                Effect.tap(api.end(input), () =>
                  Deferred.succeed(reported, undefined),
                ),
              callTool: (input) =>
                Effect.tap(api.callTool(input), () =>
                  Queue.offer(replies, input.tool),
                ),
              // Deliver the answer without advancing time to poll for steering.
              heartbeat: (beat) =>
                Effect.andThen(Deferred.await(answered), api.heartbeat(beat)),
            },
            sandboxCleanup: hold.cleanup,
          },
        )
        // A failed deadline assertion must not leave sandbox cleanup blocked.
        yield* Effect.addFinalizer(() => hold.release)
        yield* turn(1)
        yield* TestClock.adjust(2000)
        assert.strictEqual(yield* Queue.take(replies), 'ask')
        yield* question.waiting
        yield* TestClock.adjust(10_000)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        yield* answerQuestion({
          task: id,
          writer: 'person',
          actor: alice,
          question: 1,
          text: '8080',
        })
        yield* Deferred.succeed(answered, undefined)
        assert.strictEqual(yield* Queue.take(replies), 'submit_result')
        yield* checkDeadline(sessions[0], 2000)
        yield* Deferred.await(hold.closing)
        yield* TestClock.adjust(cleanup)
        yield* hold.release
        yield* awaiting(`end reply ${run}:1`, Deferred.await(reported))
        const task = yield* end
        assert.strictEqual(task.state, 'finished')
        assert.deepInclude(task.runs[run], {
          state: 'succeeded',
          result: { plan: '8080' },
        })
        assert.strictEqual(task.activeMs, 5000 + cleanup)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.notInclude(
          (yield* eventsOf(id)).map((e) => e.type),
          'harness.notice',
        )
      }),
    ),
)

it.effect(
  'a kept result wins when a turn stops with a fault during the interrupt wait',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan()
        const { sessions } = yield* runWithFakes(
          [submit('ready'), { type: 'hang' }],
          {
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  events: Stream.mapEffect(session.events, (event) =>
                    Effect.gen(function* () {
                      if (event.type !== 'turn_end') return event
                      yield* /* virtual timer: fault arrives during interrupt grace */ Effect.sleep(
                        2000,
                      )
                      return { ...event, reason: 'quota' as const }
                    }),
                  ),
                })),
            }),
          },
        )
        yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && !!t.runs[run]?.result,
        )
        yield* checkDeadline(sessions[0], 0)
        yield* TestClock.adjust(2000)
        const task = yield* end
        assert.strictEqual(task.state, 'finished')
        assert.deepInclude(task.runs[run], {
          state: 'succeeded',
          result: { plan: 'ready' },
        })
        assert.strictEqual(task.activeMs, 7000)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
)

for (const source of ['interrupt', 'stream'] as const)
  for (const kept of [false, true])
    it.effect(
      `a failed ${source} during the interrupt wait preserves ${kept ? 'the kept result' : 'the budget stop'}`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { id, run, end } = yield* plan()
            const failure = new HarnessError({
              reason: source === 'interrupt' ? 'harness_gone' : 'protocol',
              message: 'Connection closed.',
              cause: undefined,
            })
            const { sessions, turn } = yield* runWithFakes(
              [...(kept ? [submit('ready')] : []), { type: 'stuck' }],
              {
                adapter: (fake) => ({
                  ...fake,
                  start: (spec) =>
                    Effect.map(fake.start(spec), (session) => ({
                      ...session,
                      interrupt: () =>
                        Effect.andThen(
                          session.interrupt(),
                          source === 'interrupt'
                            ? Effect.fail(failure)
                            : Effect.void,
                        ),
                      events:
                        source === 'stream'
                          ? Stream.fromEffect(
                              Effect.andThen(
                                /* virtual timer: fail the stream after the interrupt */ Effect.sleep(
                                  6000,
                                ),
                                Effect.fail(failure),
                              ),
                            )
                          : session.events,
                    })),
                }),
              },
            )
            yield* turn(1)
            if (kept)
              yield* awaitTask(
                id,
                (t) => t.runs[run]?.attempt === 1 && !!t.runs[run]?.result,
              )
            yield* checkDeadline(sessions[0], 0)
            if (source === 'stream') yield* TestClock.adjust(1000)
            const task = yield* end
            if (kept) {
              assert.strictEqual(task.state, 'finished')
              assert.deepInclude(task.runs[run], {
                state: 'succeeded',
                result: { plan: 'ready' },
              })
            } else {
              assert.strictEqual(task.reason, 'run_failed:budget_time')
              assert.strictEqual(task.runs[run]?.state, 'failed')
            }
            assert.deepInclude(sessions[0], { interrupts: 1, ended: true })
            const metrics = yield* Metric.snapshot
            for (const operation of ['turn', 'interrupt']) {
              const sample = metrics.find(
                (m) => m.attributes?.operation === operation,
              )
              assert.strictEqual(sample?.attributes?.outcome, 'incomplete')
              assert.deepInclude(sample?.state, { count: 1 })
            }
            const events = yield* eventsOf(id)
            assert.notInclude(
              events.map((e) => e.type),
              'run.retried',
            )
            assert.deepInclude(events, {
              type: 'harness.notice',
              payload: { text: 'Harness: Connection closed.' },
            })
          }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
        ),
    )

it.effect(
  'a repeated idle report can settle a budget interrupt during a queued send',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, end } = yield* plan()
        const queued = yield* Deferred.make<void>()
        const { sessions, turn } = yield* runWithFakes(
          [
            { type: 'idle', background: ['build'], after: 6000 },
            { type: 'idle', background: ['build'] },
          ],
          {
            secondSend: Effect.andThen(
              Deferred.succeed(queued, undefined),
              Effect.never,
            ),
          },
        )
        yield* turn(1)
        yield* commentTask({
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Continue.',
        })
        yield* TestClock.adjust(1000)
        yield* Deferred.await(queued)
        yield* checkDeadline(sessions[0], 1000)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1000)
        assert.strictEqual((yield* end).reason, 'run_failed:budget_time')
        assert.isTrue(sessions[0]?.ended)
        const metrics = yield* Metric.snapshot
        const interrupt = metrics.find(
          (m) => m.attributes?.operation === 'interrupt',
        )
        assert.strictEqual(interrupt?.attributes?.outcome, 'success')
        assert.deepInclude(interrupt?.state, { count: 1, sum: 1000 })
        assert.isFalse(
          metrics.some((m) => m.attributes?.outcome === 'interrupted'),
        )
        assert.notInclude(
          (yield* eventsOf(id)).map((e) => e.type),
          'harness.notice',
        )
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

for (const delay of ['notice', 'cleanup'])
  it.effect.each(['reminder', 'comment'])(
    `a late %s refusal cannot replace a budget stop: delayed ${delay}`,
    (kind) =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, end } = yield* plan()
          const api = yield* inProcess
          const prompted = yield* Deferred.make<void>()
          const sending = yield* Deferred.make<void>()
          const closing = yield* Deferred.make<void>()
          const hold = yield* holdCleanup
          const reported = yield* Deferred.make<number>()
          let refused = false
          const { sessions } = yield* runWithFakes(
            () => {
              Deferred.doneUnsafe(prompted, Effect.void)
              return [
                {
                  type: 'idle',
                  background: kind === 'comment' ? ['build'] : [],
                  after: 2500,
                },
                { type: 'say', text: 'Working again.' },
                { type: 'stuck' },
              ]
            },
            {
              secondSend: Effect.gen(function* () {
                yield* Deferred.succeed(sending, undefined)
                yield* /* virtual timer: refusal follows budget expiry */ Effect.sleep(
                  6000,
                )
                refused = true
                return 'not_delivered' as const
              }),
              cleanup: Effect.asVoid(Deferred.succeed(closing, undefined)),
              sandboxCleanup: delay === 'cleanup' ? hold.cleanup : Effect.void,
              overrides: {
                append: (batch) =>
                  Effect.tap(api.append(batch), () =>
                    delay === 'notice' &&
                    batch.events.some((e) => e.type === 'harness.notice')
                      ? hold.cleanup
                      : Effect.void,
                  ),
                end: (report) =>
                  Effect.tap(api.end(report), () =>
                    Deferred.succeed(reported, report.activeMs),
                  ),
              },
            },
          )
          yield* Effect.addFinalizer(() => hold.release)
          yield* Deferred.await(prompted)
          if (kind === 'comment') {
            yield* commentTask({
              task: id,
              actor: alice,
              writer: 'person',
              text: 'Continue.',
            })
            yield* TestClock.adjust(1000)
            yield* Deferred.await(sending)
          }
          yield* TestClock.adjust(kind === 'comment' ? 3999 : 4999)
          assert.isTrue(yield* Deferred.isDone(sending))
          assert.strictEqual(sessions[0]?.interrupts, 0)
          yield* TestClock.adjust(1)
          assert.strictEqual(sessions[0]?.interrupts, 1)
          assert.isFalse(refused)
          yield* TestClock.adjust(14_999)
          assert.isTrue(refused)
          assert.isFalse(yield* Deferred.isDone(closing))
          yield* TestClock.adjust(1)
          // Let the session close without advancing time for outstanding writes.
          yield* Deferred.await(closing)
          yield* Deferred.await(hold.closing)
          assert.isTrue(sessions[0]?.ended)
          yield* TestClock.adjust(1000)
          yield* hold.release
          const active = yield* Deferred.await(reported)
          const task = yield* end
          assert.strictEqual(task.reason, 'run_failed:budget_time')
          assert.strictEqual(sessions[0]?.interrupts, 1)
          assert.strictEqual(active, delay === 'cleanup' ? 21_000 : 20_000)
          assert.strictEqual(task.activeMs, active)
        }),
      ),
  )

it.effect(
  'the budget interrupts the last setup receipt before harness start',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, end } = yield* plan()
        const api = yield* inProcess
        const keys: string[] = []
        const blocked = yield* Deferred.make<void>()
        const reported = yield* Deferred.make<void>()
        let interrupted = false
        const { sessions } = yield* runWithFakes([submit('late')], {
          answer: (command) =>
            command === 'npm ci'
              ? { stdout: `${'a'.repeat(1024 * 1024)}end` }
              : {},
          overrides: {
            append: (batch) =>
              Effect.tap(api.append(batch), () => {
                if (
                  !batch.events.some(
                    (event) =>
                      event.type === 'setup.output' &&
                      Object.hasOwn(event.payload as object, 'left_out'),
                  )
                )
                  return Effect.void
                keys.push(batch.key)
                if (keys.length > 1) return Effect.void
                return Effect.andThen(
                  Deferred.succeed(blocked, undefined),
                  Effect.onInterrupt(Effect.never, () =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                )
              }),
            end: (input) =>
              Effect.tap(api.end(input), () =>
                Deferred.succeed(reported, undefined),
              ),
          },
        })
        // Receipt recovery uses real database time, not the attempt's test clock.
        yield* Deferred.await(blocked)
        yield* TestClock.adjust(4999)
        assert.isFalse(interrupted)
        yield* TestClock.adjust(1)
        assert.isTrue(interrupted)
        yield* Deferred.await(reported)
        const task = yield* end
        assert.strictEqual(task.reason, 'run_failed:budget_time')
        assert.strictEqual(task.activeMs, 5000)
        assert.lengthOf(sessions, 0)
        assert.lengthOf(keys, 2)
        assert.strictEqual(keys[0], keys[1])
        const output = (yield* eventsOf(id)).filter(
          (e) => e.type === 'setup.output',
        )
        assert.lengthOf(output, 65)
        assert.deepStrictEqual(output[48]?.payload, { left_out: 3 })
        assert.deepInclude(output.at(-1)?.payload, {
          text: `${'a'.repeat(16381)}end`,
        })
      }),
    ),
)

const blockedBatch = Effect.fnUntraced(function* (steps: readonly Step[]) {
  const api = yield* inProcess
  const release = yield* Deferred.make<void>()
  const blocked = yield* Deferred.make<void>()
  const { sessions, turn } = yield* runWithFakes(steps, {
    overrides: {
      append: (batch) =>
        batch.events.some((e) => e.type === 'agent.message')
          ? Effect.gen(function* () {
              yield* Deferred.succeed(blocked, undefined)
              yield* Deferred.await(release)
              return yield* api.append(batch)
            })
          : api.append(batch),
    },
  })
  yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
  yield* turn(1)
  yield* TestClock.adjust(500)
  yield* Deferred.await(blocked)
  return { sessions, release: Deferred.succeed(release, undefined) }
})

it.effect(
  'a missing batch receipt cannot hold the harness open after a forced end',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, end } = yield* plan()
        const { sessions, release } = yield* blockedBatch([
          { type: 'say', text: 'Working.' },
          { type: 'stuck' },
        ])
        yield* checkDeadline(sessions[0], 500)
        yield* expireInterrupt(sessions[0])
        assert.isTrue(sessions[0]?.ended)
        yield* release
        assert.strictEqual((yield* end).reason, 'run_failed:budget_time')
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'agent.message'),
          1,
        )
      }),
    ),
)

it.effect(
  'notices during the interrupt wait apply backpressure without delaying closure',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, end } = yield* plan()
        const api = yield* inProcess
        const release = yield* Deferred.make<void>()
        let read = 0
        const { sessions, turn } = yield* runWithFakes(
          [
            { type: 'wait', duration: 6000 },
            ...Array.from({ length: 150 }, () => ({
              type: 'notice' as const,
              text: 'Still working.',
            })),
            { type: 'stuck' },
          ],
          {
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  interrupt: () => Effect.void,
                  events: Stream.tap(session.events, () =>
                    Effect.sync(() => {
                      read++
                    }),
                  ),
                })),
            }),
            overrides: {
              append: (batch) =>
                batch.events.length === 50
                  ? Effect.andThen(Deferred.await(release), api.append(batch))
                  : api.append(batch),
            },
          },
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* turn(1)
        yield* TestClock.adjust(7000)
        assert.strictEqual(read, 50)
        yield* TestClock.adjust(12_999)
        assert.isFalse(sessions[0]?.ended, 'before the interrupt deadline')
        yield* TestClock.adjust(1)
        assert.isTrue(sessions[0]?.ended, 'at the interrupt deadline')
        assert.strictEqual(read, 50)
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual((yield* end).reason, 'run_failed:budget_time')
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'harness.notice'),
          51,
        )
      }),
    ),
)

it.effect(
  'expiry retries only the admitted call when submissions overlap',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { run, end } = yield* plan()
        const api = yield* inProcess
        const ids: string[] = []
        const admitted = yield* Deferred.make<void>()
        yield* runWithFakes([submit('ready')], {
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              fake.start({
                ...spec,
                tools: {
                  ...spec.tools,
                  call: (name, args) =>
                    Effect.all(
                      [
                        spec.tools.call(name, args),
                        spec.tools.call(name, { result: {} }),
                      ],
                      { concurrency: 'unbounded' },
                    ).pipe(Effect.map(([reply]) => reply)),
                },
              }),
          }),
          overrides: {
            callTool: (input) => {
              ids.push(input.id)
              return ids.length === 1
                ? Effect.andThen(
                    Deferred.succeed(admitted, undefined),
                    Effect.never,
                  )
                : api.callTool(input)
            },
          },
        })
        yield* Deferred.await(admitted)
        yield* TestClock.adjust(4999)
        assert.lengthOf(ids, 1)
        yield* TestClock.adjust(1)
        assert.deepInclude((yield* end).runs[run], {
          state: 'succeeded',
          result: { plan: 'ready' },
        })
        assert.lengthOf(ids, 2)
        assert.strictEqual(ids[0], ids[1])
      }),
    ),
)

for (const when of ['before', 'after'] as const)
  it.effect(
    `expiry ${when} the result commits repeats the unanswered call once with its id`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, run, ended } = yield* plan()
          const api = yield* inProcess
          const ids: string[] = []
          const pending = yield* Deferred.make<void>()
          yield* runWithFakes([submit('first'), submit('second')], {
            overrides: {
              callTool: (input) => {
                ids.push(input.id)
                if (ids.length !== 2) return api.callTool(input)
                return Effect.gen(function* () {
                  if (when === 'after') yield* api.callTool(input)
                  yield* Deferred.succeed(pending, undefined)
                  return yield* Effect.never
                })
              },
            },
          })
          yield* Deferred.await(pending)
          yield* TestClock.adjust(4999)
          assert.lengthOf(ids, 2)
          assert.lengthOf(
            (yield* eventsOf(id)).filter((e) => e.type === 'result.submitted'),
            when === 'before' ? 1 : 2,
          )
          yield* TestClock.adjust(1)
          const task = yield* awaitTask(id, observed('expiry.end', ended))
          mark('expiry.result', task)
          assert.deepInclude(task.runs[run], {
            state: 'succeeded',
            result: { plan: 'second' },
          })
          mark('expiry.calls', task)
          assert.lengthOf(ids, 3)
          mark('expiry.id', task)
          assert.strictEqual(ids[1], ids[2])
          mark('expiry.submissions', task)
          assert.lengthOf(
            (yield* eventsOf(id)).filter((e) => e.type === 'result.submitted'),
            2,
          )
          clearCheckpoint()
        }),
      ),
  )

it.effect('a result received before expiry survives a blocked batch', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run, end } = yield* plan()
      const { sessions, release } = yield* blockedBatch([
        { type: 'say', text: 'Done.' },
        { type: 'wait', duration: 1000 },
        submit('ready'),
      ])
      yield* TestClock.adjust(4499)
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust(1)
      assert.isTrue(sessions[0]?.ended)
      yield* release
      const task = yield* end
      assert.deepInclude(task.runs[run], {
        state: 'succeeded',
        result: { plan: 'ready' },
      })
      const events = (yield* eventsOf(id)).map((e) => e.type)
      assert.deepEqual(
        events.filter((type) =>
          ['agent.message', 'result.submitted', 'run.ended'].includes(type),
        ),
        ['agent.message', 'result.submitted', 'run.ended'],
      )
    }),
  ),
)

for (const idle of [false, true])
  it.effect(
    `a blocked batch cannot hide ${idle ? 'an idle session' : 'an acknowledged interrupt'}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, end } = yield* plan()
          const { sessions, release } = yield* blockedBatch(
            idle
              ? [{ type: 'say', text: 'Done.' }]
              : [
                  ...Array.from({ length: 50 }, () => ({
                    type: 'say' as const,
                    text: 'Working.',
                  })),
                  { type: 'hang' },
                ],
          )
          yield* checkDeadline(sessions[0], 500, idle ? 0 : 1)
          assert.strictEqual(sessions[0]?.interrupts, idle ? 0 : 1)
          assert.isTrue(sessions[0]?.ended)
          yield* release
          assert.strictEqual((yield* end).reason, 'run_failed:budget_time')
          assert.notMatch(
            JSON.stringify(yield* eventsOf(id)),
            /interrupt.*process/,
          )
        }),
      ),
  )

it.effect('the budget can expire before the harness connects', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { run, end } = yield* plan()
      const connecting = yield* Deferred.make<void>()
      const { sessions } = yield* runWithFakes([], {
        adapter: (fake) => ({ ...fake, engineTools: 'http' }),
        connected: Effect.andThen(
          Deferred.succeed(connecting, undefined),
          Effect.never,
        ),
      })
      yield* Deferred.await(connecting)
      yield* TestClock.adjust(4999)
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust(1)
      const task = yield* end
      assert.strictEqual(task.reason, 'run_failed:budget_time')
      assert.strictEqual(task.runs[run]?.state, 'failed')
      assert.deepInclude(sessions[0], {
        ended: true,
        messages: [],
        interrupts: 0,
      })
    }),
  ),
)

it.effect(
  'only the newest valid result restarts the ten minutes, even for a stuck turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan('45m')
        const api = yield* inProcess
        const replies = yield* Queue.unbounded<boolean>()
        const reported = yield* Deferred.make<void>()
        const transcripts = memoryTranscripts()
        let raw: Buffer | undefined
        const { sessions } = yield* runWithFakes(
          [
            submit('first'),
            { type: 'wait', duration: 60_000 },
            submit('second'),
            { type: 'wait', duration: 60_000 },
            { type: 'call', name: 'submit_result', args: { result: {} } },
            { type: 'say', text: 'Still working.' },
            { type: 'stuck' },
          ],
          {
            transcripts,
            overrides: {
              callTool: (input) =>
                Effect.tap(api.callTool(input), (reply) =>
                  Queue.offer(replies, reply.ok),
                ),
              end: (input) => {
                raw = transcripts.read(input)
                return Effect.tap(api.end(input), () =>
                  Deferred.succeed(reported, undefined),
                )
              },
            },
          },
        )
        // Advance only between replies. Database latency is not scripted work.
        assert.isTrue(yield* Queue.take(replies))
        yield* TestClock.adjust(60_000)
        assert.isTrue(yield* Queue.take(replies))
        yield* TestClock.adjust(60_000)
        assert.isFalse(yield* Queue.take(replies))
        yield* TestClock.adjust(539_999)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        yield* TestClock.adjust(1)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        yield* expireInterrupt(sessions[0])
        yield* Deferred.await(reported)
        assert.isTrue(sessions[0]?.ended)
        assert.isDefined(raw)
        assert.include(gunzipSync(raw).toString(), 'Still working.')
        const task = yield* end
        assert.strictEqual(task.state, 'finished')
        assert.deepInclude(task.runs[run], {
          state: 'succeeded',
          result: { plan: 'second' },
        })
        assert.strictEqual(task.activeMs, 675_000)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        const events = yield* eventsOf(id)
        assert.include(
          events.map((e) => e.type),
          'agent.message',
        )
        assert.include(
          events.map((e) => e.type),
          'result.rejected',
        )
        const notices = events.filter((e) => e.type === 'harness.notice')
        assert.lengthOf(
          notices.filter((e) =>
            JSON.stringify(e.payload).includes('after its result'),
          ),
          1,
        )
        assert.match(JSON.stringify(notices), /interrupt.*process/)
      }),
    ),
)

it.effect.each([false, true])(
  'a forced reminder recovers its interrupted receipt (injection: %s)',
  (injectMidTurn) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan()
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? []
              : [
                  { type: 'say', text: 'Done.' },
                  submit('ready'),
                  { type: 'stuck' },
                ],
          { injectMidTurn, ackDelay: 30_000 },
        )
        yield* awaitTask(
          id,
          (task) => task.runs[run]?.attempt === 1 && !!task.runs[run]?.result,
        )
        yield* checkDeadline(sessions[0], 0)
        yield* expireInterrupt(sessions[0])
        yield* end
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        const metrics = yield* Metric.snapshot
        for (const [operation, outcome] of [
          ['turn', 'forced'],
          ['first_output', 'success'],
        ]) {
          const sample = metrics.find(
            (m) =>
              m.attributes?.operation === operation &&
              m.attributes?.outcome === outcome,
          )
          assert.deepInclude(sample?.state, { count: 1 }, operation)
        }
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect.each([false, true])(
  'a stuck comment turn is forced before its receipt (injection: %s)',
  (injectMidTurn) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, end } = yield* plan()
        const { sessions, turn } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [{ type: 'idle', background: ['build'] }]
              : [{ type: 'say', text: 'Working.' }, { type: 'stuck' }],
          { injectMidTurn, ackDelay: 30_000 },
        )
        yield* turn(1)
        yield* commentTask({
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Continue.',
        })
        yield* TestClock.adjust(1000)
        yield* turn(2)
        yield* checkDeadline(sessions[0], 1000)
        yield* expireInterrupt(sessions[0])
        yield* end
        assert.strictEqual(sessions[0]?.interrupts, 1)
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.sameMembers(
          turns.map((m) => m.attributes?.outcome),
          ['success', 'forced'],
        )
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect('silence cuts short a redirect interrupt before its deadline', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run, end } = yield* plan('10m')
      const control = yield* redirect
      const { sessions, turn, beats } = yield* runWithFakes(
        [{ type: 'stuck' }],
        { adapter: control.adapter },
      )
      yield* turn(1)
      yield* TestClock.adjust(295_000)
      yield* beats.at(-1)?.settled ?? Effect.void
      yield* redirectTask({
        run,
        task: id,
        actor: alice,
        writer: 'person',
        text: 'Turn around.',
      })
      yield* TestClock.adjust(1000)
      yield* control.interrupted
      yield* TestClock.adjust(3999)
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust(1)
      yield* end
      const samples = (yield* Metric.snapshot).filter(
        (m) => m.attributes?.operation === 'interrupt',
      )
      assert.lengthOf(samples, 1)
      assert.strictEqual(samples[0]?.attributes?.outcome, 'incomplete')
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  ),
)

it.effect('idle during interrupt cancellation cannot replace the timeout', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { end } = yield* plan()
      const started = yield* Deferred.make<void>()
      const cancellation = yield* holdCleanup
      const { turn: prompt } = yield* runWithFakes(
        [{ type: 'wait', duration: 21_000 }],
        {
          adapter: (base) => ({
            ...base,
            start: (spec) =>
              Effect.map(base.start(spec), (session) => ({
                ...session,
                interrupt: () =>
                  Effect.onInterrupt(
                    Effect.andThen(
                      Deferred.succeed(started, undefined),
                      Effect.never,
                    ),
                    () => cancellation.cleanup,
                  ),
              })),
          }),
        },
      )
      yield* Effect.addFinalizer(() => cancellation.release)
      yield* prompt(1)
      yield* TestClock.adjust(4999)
      assert.isFalse(yield* Deferred.isDone(started))
      yield* TestClock.adjust(1)
      yield* Deferred.await(started)
      yield* TestClock.adjust(14_999)
      assert.isFalse(yield* Deferred.isDone(cancellation.closing))
      yield* TestClock.adjust(1)
      yield* Deferred.await(cancellation.closing)
      yield* TestClock.adjust(2000)
      yield* cancellation.release
      yield* end
      const metrics = yield* Metric.snapshot
      const interrupt = metrics.find(
        (m) => m.attributes?.operation === 'interrupt',
      )
      assert.strictEqual(interrupt?.attributes?.outcome, 'timeout')
      assert.deepInclude(interrupt?.state, { count: 1, sum: 15_000 })
      const turn = metrics.find((m) => m.attributes?.operation === 'turn')
      assert.strictEqual(turn?.attributes?.outcome, 'forced')
      assert.deepInclude(turn?.state, { count: 1, sum: 20_000 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  ),
)

it.effect('the first event timeout cannot cut short the interrupt wait', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { end } = yield* plan('295s')
      const { sessions, turn } = yield* runWithFakes([{ type: 'stuck' }])
      yield* turn(1)
      yield* TestClock.adjust(294_999)
      assert.strictEqual(sessions[0]?.interrupts, 0)
      yield* TestClock.adjust(1)
      assert.strictEqual(sessions[0]?.interrupts, 1)
      yield* expireInterrupt(sessions[0])
      const task = yield* end
      assert.strictEqual(task.reason, 'run_failed:budget_time')
      assert.strictEqual(task.activeMs, 310_000)
      assert.strictEqual(sessions[0]?.interrupts, 1)
    }),
  ),
)

it.effect(
  'a forced end awaits its notice receipt without charging for it',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { end } = yield* plan()
        const api = yield* inProcess
        const committed = yield* Deferred.make<void>()
        const receipt = yield* Deferred.make<void>()
        let received = false
        let reported: number | undefined
        const { sessions, beats, turn } = yield* runWithFakes(
          [{ type: 'stuck' }],
          {
            overrides: {
              append: (batch) =>
                Effect.tap(api.append(batch), () =>
                  Effect.gen(function* () {
                    if (!batch.events.some((e) => e.type === 'harness.notice'))
                      return
                    yield* Deferred.succeed(committed, undefined)
                    yield* Deferred.await(receipt)
                    received = true
                  }),
                ),
              end: (report) => {
                assert.isTrue(received)
                reported = report.activeMs
                return api.end(report)
              },
            },
          },
        )
        yield* turn(1)
        yield* checkDeadline(sessions[0], 0)
        yield* expireInterrupt(sessions[0])
        assert.deepInclude(sessions[0], { ended: true, interrupts: 1 })
        yield* Deferred.await(committed)
        // Let the previous renewal finish before advancing the receipt clock.
        yield* beats.at(-1)?.settled ?? Effect.void
        const before = beats.length
        yield* TestClock.adjust(1200)
        const waiting = beats.slice(before).flatMap((b) => b.attempts)
        yield* Deferred.succeed(receipt, undefined)
        const task = yield* end
        assert.strictEqual(task.reason, 'run_failed:budget_time')
        assert.strictEqual(task.activeMs, 20_000)
        assert.strictEqual(reported, task.activeMs)
        assert.isNotEmpty(waiting)
        for (const beat of waiting) assert.strictEqual(beat.activeMs, reported)
      }),
    ),
)

it.effect(
  'waiting for idle and cleanup costs the same with diagnostics off',
  () =>
    Effect.gen(function* () {
      const run = withStore(() =>
        Effect.gen(function* () {
          const { end } = yield* plan()
          const sessionClose = yield* holdCleanup
          const sandboxClose = yield* holdCleanup
          const { sessions, turn } = yield* runWithFakes([{ type: 'hang' }], {
            harness: { cleanup: sessionClose.cleanup },
            sandboxCleanup: sandboxClose.cleanup,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  events: Stream.tap(session.events, (event) =>
                    event.type === 'turn_end'
                      ? /* virtual timer: charge idle wait */ Effect.sleep(400)
                      : Effect.void,
                  ),
                })),
            }),
          })
          yield* Effect.addFinalizer(() => sandboxClose.release)
          yield* Effect.addFinalizer(() => sessionClose.release)
          yield* turn(1)
          yield* checkDeadline(sessions[0], 0)
          yield* TestClock.adjust(400)
          yield* Deferred.await(sessionClose.closing)
          yield* TestClock.adjust(800)
          yield* sessionClose.release
          yield* Deferred.await(sandboxClose.closing)
          yield* TestClock.adjust(300)
          yield* sandboxClose.release
          const task = yield* end
          assert.strictEqual(task.reason, 'run_failed:budget_time')
          return task.activeMs
        }),
      )
      const off: Metric.MetricRegistry = new Map()
      off.set = () => off
      const baseline = yield* Effect.scoped(run).pipe(
        Effect.provideService(Metric.MetricRegistry, off),
      )
      assert.strictEqual(off.size, 0)
      assert.strictEqual(baseline, 6500)
      assert.strictEqual(yield* Effect.scoped(run), baseline)
      const metrics = yield* Metric.snapshot
      for (const [operation, sum] of [
        ['interrupt', 400],
        ['session_cleanup', 800],
        ['sandbox_cleanup', 300],
      ] as const) {
        const sample = metrics.find(
          (m) => m.attributes?.operation === operation,
        )
        assert.strictEqual(sample?.attributes?.outcome, 'success', operation)
        assert.deepInclude(sample?.state, { count: 1, sum })
      }
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
)

for (const mode of ['hang', 'stuck', 'unsupported'] as const)
  it.effect(`the time limit stops a turn: ${mode}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, end } = yield* plan()
        const api = yield* inProcess
        const toolsCommitted = yield* Deferred.make<void>()
        const receipt = yield* Deferred.make<void>()
        const { sessions, turn: prompt } = yield* runWithFakes(
          [{ type: mode === 'unsupported' ? 'hang' : mode }],
          {
            overrides: {
              append: (batch) =>
                Effect.tap(api.append(batch), () => {
                  if (!batch.events.some((event) => event.type === 'run.tools'))
                    return Effect.void
                  return Effect.andThen(
                    Deferred.succeed(toolsCommitted, undefined),
                    Deferred.await(receipt),
                  )
                }),
            },
            adapter: (fake) => ({
              ...fake,
              capabilities: {
                ...fake.capabilities,
                interrupt: mode !== 'unsupported',
              },
            }),
          },
        )
        yield* Deferred.await(toolsCommitted)
        yield* TestClock.adjust(1100)
        yield* Deferred.succeed(receipt, undefined)
        yield* prompt(1)
        yield* checkDeadline(sessions[0], 1100, mode === 'unsupported' ? 0 : 1)
        if (mode === 'stuck') yield* expireInterrupt(sessions[0])
        const task = yield* end
        assert.deepInclude(task, {
          state: 'needs_decision',
          reason: 'run_failed:budget_time',
        })
        assert.strictEqual(task.runs[run]?.state, 'failed')
        const expected = mode === 'stuck' ? 20_000 : 5000
        assert.strictEqual(task.activeMs, expected)
        const metrics = yield* Metric.snapshot
        const turn = metrics.find((m) => m.attributes?.operation === 'turn')
        assert.strictEqual(
          turn?.attributes?.outcome,
          mode === 'hang' ? 'interrupted' : 'forced',
        )
        assert.deepInclude(turn?.state, { count: 1, sum: expected - 1100 })
        const interrupts = metrics.filter(
          (m) => m.attributes?.operation === 'interrupt',
        )
        if (mode === 'unsupported') assert.isEmpty(interrupts)
        else {
          assert.lengthOf(interrupts, 1)
          assert.strictEqual(
            interrupts[0]?.attributes?.outcome,
            mode === 'hang' ? 'success' : 'timeout',
          )
          assert.deepInclude(interrupts[0]?.state, {
            count: 1,
            sum: mode === 'hang' ? 0 : 15000,
          })
        }
        assert.strictEqual(
          sessions[0]?.interrupts,
          mode === 'unsupported' ? 0 : 1,
        )
        assert.isTrue(sessions[0]?.ended)
        const notices = (yield* eventsOf(id)).filter(
          (e) => e.type === 'harness.notice',
        )
        assert.lengthOf(notices, mode === 'stuck' ? 1 : 0)
        if (mode === 'stuck')
          assert.match(JSON.stringify(notices), /interrupt.*process/)
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
  )
