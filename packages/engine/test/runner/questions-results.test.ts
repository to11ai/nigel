import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import type { Liveness } from '../../src/runs/heartbeat.ts'
import { NoAnswerError } from '../../src/store/database.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { marks, toolSessions } from '../helpers/mcp.ts'
import { afterIdle } from '../helpers/receipts.ts'
import { alice, withStore } from '../helpers/store.ts'

const by = { writer: 'person', actor: alice } as const
const port = { text: 'Which port?' }
const host = { text: 'Which host?', to: ['bob', 'alice'] }

const payloads = (task: string, type: string) =>
  Effect.map(eventsOf(task), (events) =>
    events.filter((e) => e.type === type).map((e) => e.payload),
  )

for (const path of ['call', 'http'] as const) {
  describe(path, () => {
    const setup = Effect.fnUntraced(function* (
      overrides: Partial<RunnerForm>,
      duration = 1000,
      beforeInterrupt: Effect.Effect<void> | false = Effect.void,
      redirectReceipt?: Deferred.Deferred<void>,
    ) {
      const { project } = yield* applyProcess(`process:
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
`)
      const { id: task } = yield* createTask(newTask(project))
      const run = yield* queuedRun(task)
      const { track, next } = yield* toolSessions(path)
      const readPastIdle = yield* Deferred.make<void>()
      const redirected = yield* Deferred.make<void>()
      const accepted = yield* Queue.unbounded<void>()
      const server =
        path === 'http' ? yield* ToolServer.http : ToolServer.inProcess
      // Keep each turn open until the test advances the clock.
      const { sessions, beats, tickClaim } = yield* runWithFakes(
        (turn, text, session) => {
          if (
            session.env.NIGEL_RUN_ID === run &&
            turn === 2 &&
            text.startsWith('Redirect from')
          )
            Deferred.doneUnsafe(redirected, Effect.void)
          return [{ type: 'wait', duration }]
        },
        {
          overrides,
          harness: {
            interrupt: beforeInterrupt !== false,
            delivery: (_, text) =>
              redirectReceipt && text.startsWith('Redirect from')
                ? { reply: redirectReceipt }
                : {},
          },
          server: {
            open: (call) =>
              server.open(
                Effect.fnUntraced(function* (name, args) {
                  const reply = yield* Effect.forkChild(call(name, args), {
                    startImmediately: true,
                  })
                  yield* Queue.offer(accepted, undefined)
                  return yield* Fiber.join(reply)
                }),
              ),
          },
          adapter: (fake) => ({
            ...fake,
            engineTools: path,
            start: (spec) =>
              Effect.gen(function* () {
                const session = yield* track(spec, yield* fake.start(spec))
                if (
                  spec.env.NIGEL_RUN_ID !== run ||
                  spec.env.NIGEL_ATTEMPT !== '1'
                )
                  return session
                return {
                  ...session,
                  events: afterIdle(session.events, readPastIdle),
                  interrupt: beforeInterrupt
                    ? () => Effect.andThen(beforeInterrupt, session.interrupt())
                    : session.interrupt,
                }
              }),
          }),
        },
      )
      const { tools, call, receipt } = yield* next
      const submit = Effect.fnUntraced(function* (
        name: string,
        args: Record<string, unknown>,
      ) {
        const reply = yield* Effect.forkChild(call(name, args))
        yield* Queue.take(accepted)
        return reply
      })
      const firstBeat = Effect.gen(function* () {
        const [first] = beats
        assert.isDefined(first)
        assert.isTrue(
          first.attempts.some((a) => a.run === run && a.attempt === 1),
        )
        yield* first.settled
      })
      return {
        task,
        run,
        sessions,
        beats,
        firstBeat,
        tickClaim,
        call,
        submit,
        tools,
        project,
        next,
        receipt,
        readPastIdle,
        redirected,
      }
    })
    const start = setup({})

    it.effect.each(['idle', 'reply'])(
      'refuses calls until both idle and the last reply arrive (%s first)',
      (first) =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const release = yield* Deferred.make<void>()
            const stopping = yield* Deferred.make<void>()
            const stop = yield* Deferred.make<void>()
            const releaseReceipt = yield* Deferred.make<void>()
            const confirmed = yield* Deferred.make<void>()
            const calls: string[] = []
            const {
              task,
              run,
              sessions,
              call,
              submit,
              project,
              next,
              receipt,
              readPastIdle,
              redirected,
            } = yield* setup(
              {
                heartbeat: (beat) =>
                  Effect.tap(
                    api.heartbeat(beat),
                    (): Effect.Effect<void> =>
                      beat.attempts.some(
                        (a) =>
                          a.run === run &&
                          a.attempt === 1 &&
                          a.confirmed?.some(
                            (c) => c.id === 1 && c.way === 'next_turn',
                          ),
                      )
                        ? Deferred.succeed(confirmed, undefined)
                        : Effect.void,
                  ),
                callTool: Effect.fnUntraced(function* (input) {
                  calls.push(input.tool)
                  if (calls.length === 1) yield* Deferred.await(release)
                  return yield* api.callTool(input)
                }),
              },
              60000,
              Effect.andThen(
                Deferred.succeed(stopping, undefined),
                Deferred.await(stop),
              ),
              releaseReceipt,
            )
            const active = yield* submit('post_update', { text: 'Accepted' })
            const queued = yield* submit('get_task', {})
            yield* createTask(newTask(project))
            yield* redirectTask({ task, run, ...by, text: 'Use HTTPS.' })
            yield* TestClock.adjust(1000)
            yield* Deferred.await(stopping)
            const other = yield* next
            const idle = Effect.gen(function* () {
              yield* Deferred.succeed(stop, undefined)
              yield* Deferred.await(readPastIdle)
              assert.strictEqual(sessions[0]?.interrupts, 1)
            })
            const reply = Effect.gen(function* () {
              yield* Deferred.succeed(release, undefined)
              assert.isTrue((yield* Fiber.join(active)).ok)
              const view = yield* Fiber.join(queued)
              if (!('task' in view)) return assert.fail('expected a task')
              const note = view.task.thread.notes.at(-1)?.text ?? ''
              assert.strictEqual(note, marks(note)('Accepted'))
            })
            yield* first === 'idle' ? idle : reply
            assert.lengthOf(sessions[0]?.messages ?? [], 1)
            const pending = { ok: false, fault: 'redirect_pending' } as const
            const dispatched = calls.length
            assert.deepInclude(
              yield* call('post_update', { text: 'Late' }),
              pending,
            )
            assert.lengthOf(calls, dispatched)
            assert.isTrue(
              (yield* other.call('post_update', { text: 'Other' })).ok,
            )
            yield* first === 'idle' ? reply : idle
            yield* Deferred.await(redirected)
            assert.include(sessions[0]?.messages[1] ?? '', 'Use HTTPS.')
            assert.isTrue((yield* call('post_update', { text: 'New' })).ok)
            assert.deepInclude(
              yield* call('ask', { questions: [host] }),
              pending,
            )
            assert.deepInclude(
              yield* call('submit_result', { result: { plan: 'New' } }),
              pending,
            )
            assert.deepStrictEqual(calls.slice(-2), ['ask', 'submit_result'])
            yield* Deferred.succeed(releaseReceipt, undefined)
            yield* receipt(2)
            yield* TestClock.adjust(1000)
            yield* Deferred.await(confirmed)
            assert.isTrue(
              (yield* call('submit_result', { result: { plan: 'New' } })).ok,
            )
          }),
        ),
    )

    it.effect('an idle session drains without interrupt support', () =>
      withStore(() =>
        Effect.gen(function* () {
          const api = yield* inProcess
          const release = yield* Deferred.make<void>()
          const {
            task,
            run,
            sessions,
            beats,
            firstBeat,
            submit,
            call,
            receipt,
            readPastIdle,
          } = yield* setup(
            {
              callTool: (input) =>
                Effect.andThen(Deferred.await(release), api.callTool(input)),
            },
            1000,
            false,
          )
          const active = yield* submit('get_task', {})
          yield* TestClock.adjust(1000)
          yield* firstBeat
          yield* redirectTask({ task, run, ...by, text: 'Use HTTPS.' })
          // While the first call is held, the reader can move past turn_end
          // only once the redirect has paused new calls.
          yield* TestClock.adjust(1000)
          yield* Deferred.await(readPastIdle)
          assert.isTrue(beats.some((beat) => beat.steering.length === 1))
          assert.isFalse(sessions[0]?.ended)
          assert.lengthOf(sessions[0]?.messages ?? [], 1)
          assert.deepInclude(yield* call('get_task', {}), {
            fault: 'redirect_pending',
          })
          yield* Deferred.succeed(release, undefined)
          assert.isTrue((yield* Fiber.join(active)).ok)
          yield* receipt(2)
          assert.strictEqual(sessions[0]?.interrupts, 0)
          assert.isTrue((yield* call('get_task', {})).ok)
        }),
      ),
    )

    it.effect.each(['unsupported', 0, 3000, 5000] as const)(
      'gives the redirect to a fresh handle when stopping fails (heartbeat delay: %s)',
      (delay) =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const ready = yield* Deferred.make<void>()
            const deliver = yield* Deferred.make<void>()
            const entered = yield* Deferred.make<void>()
            const stopped = yield* Deferred.make<void>()
            const interrupt = delay !== 'unsupported'
            const scenario = yield* setup(
              {
                heartbeat: Effect.fnUntraced(function* (beat) {
                  const replies = yield* api.heartbeat(beat)
                  if (
                    interrupt &&
                    replies.some(
                      (reply) => reply.alive && reply.steering.length > 0,
                    )
                  ) {
                    yield* Deferred.succeed(ready, undefined)
                    yield* Deferred.await(deliver)
                  }
                  return replies
                }),
              },
              60000,
              interrupt &&
                Effect.gen(function* () {
                  yield* Deferred.succeed(entered, undefined)
                  return yield* Effect.onInterrupt(Effect.never, () =>
                    Deferred.succeed(stopped, undefined),
                  )
                }),
            )
            const { task, run, sessions, tools, next, tickClaim } = scenario
            yield* redirectTask({ task, run, ...by, text: 'Use HTTPS.' })
            yield* TestClock.adjust(1000)
            if (interrupt) {
              yield* Deferred.await(ready)
              yield* TestClock.adjust(delay)
              // The runner sets the deadline before the adapter enters interrupt.
              yield* Deferred.succeed(deliver, undefined)
              yield* Deferred.await(entered)
              yield* TestClock.adjust(14999)
              assert.isFalse(yield* Deferred.isDone(stopped))
              assert.isFalse(sessions[0]?.ended)
              assert.lengthOf(sessions, 1)
              yield* TestClock.adjust(1)
              yield* Deferred.await(stopped)
            }
            // Why: a claim in flight can take the run before the first fold.
            const returned = yield* awaitTask(task, (t) => {
              const current = t.runs[run]
              return (
                current?.giveBacks === 1 &&
                (current.attempt === 2 ||
                  (current.attempt === 1 && current.state === 'queued'))
              )
            })
            assert.isTrue(sessions[0]?.ended)
            if (returned.runs[run]?.attempt === 1) yield* tickClaim
            const replacement = yield* next
            assert.strictEqual(replacement.env.NIGEL_RUN_ID, run)
            assert.strictEqual(replacement.env.NIGEL_ATTEMPT, '2')
            assert.lengthOf(sessions[1]?.messages ?? [], 1)
            assert.include(sessions[1]?.messages[0] ?? '', 'Use HTTPS.')
            assert.lengthOf(sessions[0]?.messages ?? [], 1)
            if (path === 'http') {
              assert.notStrictEqual(tools.token, replacement.tools.token)
              const response = yield* Effect.promise(() =>
                fetch(tools.address, {
                  headers: { Authorization: `Bearer ${tools.token}` },
                }),
              )
              assert.strictEqual(response.status, 401)
            } else {
              const old = yield* Effect.forkChild(tools.call('get_task', {}))
              assert.strictEqual((yield* Fiber.await(old))._tag, 'Failure')
            }
            assert.isTrue((yield* replacement.call('get_task', {})).ok)
            assert.lengthOf(sessions, 2)
          }),
        ),
    )

    it.effect(
      'closing an attempt interrupts its active call and drops its queue without stopping another attempt',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const entered = yield* Deferred.make<void>()
            const interrupted = yield* Deferred.make<void>()
            const calls: string[] = []
            const scenario = yield* setup(
              {
                callTool: Effect.fnUntraced(function* (input) {
                  if (input.tool === 'post_update')
                    return yield* api.callTool(input)
                  calls.push(input.tool)
                  yield* Deferred.succeed(entered, undefined)
                  return yield* Effect.onInterrupt(Effect.never, () =>
                    Deferred.succeed(interrupted, undefined),
                  )
                }),
              },
              60000,
            )
            const { task, run, submit, project, next, firstBeat } = scenario
            const active = yield* submit('ask', { questions: [port] })
            yield* Deferred.await(entered)
            const queued = yield* submit('submit_result', {
              result: { plan: 'Too late' },
            })
            const other = yield* createTask(newTask(project))
            yield* TestClock.adjust(1000)
            const { call } = yield* next
            assert.isTrue((yield* call('post_update', { text: 'Before' })).ok)
            assert.deepStrictEqual(calls, ['ask'])
            yield* firstBeat
            yield* cancelTask({ task, ...by })
            yield* TestClock.adjust(1000)
            yield* awaitTask(
              task,
              (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
            )
            assert.isTrue(yield* Deferred.isDone(interrupted))
            for (const fiber of [active, queued])
              assert.strictEqual((yield* Fiber.await(fiber))._tag, 'Failure')
            assert.deepStrictEqual(calls, ['ask'])
            assert.isTrue((yield* call('post_update', { text: 'After' })).ok)
            assert.deepStrictEqual(yield* payloads(other.id, 'update.posted'), [
              { text: 'Before' },
              { text: 'After' },
            ])
          }),
        ),
    )

    it.effect(
      'keeps a disconnected ask and repeats only the lost API reply under its id',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const committed = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const ids: string[] = []
            const { task, tools, call, sessions, receipt } = yield* setup({
              callTool: Effect.fnUntraced(function* (input) {
                ids.push(input.id)
                const reply = yield* api.callTool(input)
                if (ids.length === 1) {
                  yield* Deferred.succeed(committed, undefined)
                  yield* Deferred.await(release)
                  return yield* new NoAnswerError({
                    message: 'Reply lost',
                    cause: undefined,
                  })
                }
                return reply
              }),
            })
            const args = { questions: [port] }
            const first = yield* Effect.forkChild(
              path === 'call'
                ? Effect.asVoid(call('ask', args))
                : Effect.asVoid(
                    Effect.promise((signal) =>
                      fetch(tools.address, {
                        signal,
                        method: 'POST',
                        headers: {
                          Authorization: `Bearer ${tools.token}`,
                          'Content-Type': 'application/json',
                          Accept: 'application/json, text/event-stream',
                        },
                        body: JSON.stringify({
                          jsonrpc: '2.0',
                          id: 1,
                          method: 'tools/call',
                          params: { name: 'ask', arguments: args },
                        }),
                      }).then((response) => response.text()),
                    ),
                  ),
            )
            yield* Deferred.await(committed)
            yield* Fiber.interrupt(first)
            yield* Deferred.succeed(release, undefined)
            yield* answerQuestion({ task, ...by, question: 1, text: '8080' })
            yield* TestClock.adjust(1000)
            yield* receipt(2)
            assert.include(sessions[0]?.messages[1] ?? '', '8080')
            assert.deepInclude(yield* call('ask', args), { questions: [2] })
            assert.lengthOf(ids, 3)
            assert.strictEqual(ids[0], ids[1])
            assert.notStrictEqual(ids[1], ids[2])
            assert.deepStrictEqual(yield* payloads(task, 'question.asked'), [
              { number: 1, ...port },
              { number: 2, ...port },
            ])
          }),
        ),
    )

    it.effect.each([1, 2])(
      'judges idle turn %i after queued submissions and asks in acceptance order',
      (turn) =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const release = yield* Deferred.make<void>()
            const entered = yield* Deferred.make<void>()
            const calls: string[] = []
            const { task, run, sessions, submit, receipt } = yield* setup({
              callTool: Effect.fnUntraced(function* (input) {
                calls.push(input.tool)
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return yield* api.callTool(input)
              }),
            })
            // Leave the first turn empty to exercise the reminder turn too.
            if (turn === 2) {
              yield* TestClock.adjust(1000)
              yield* receipt(2)
              assert.include(sessions[0]?.messages[1] ?? '', 'submit_result')
            }
            const first = yield* submit('submit_result', {
              result: { plan: 7 },
            })
            yield* Deferred.await(entered)
            const result = { plan: 'Use port 8080.' }
            const second = yield* submit('submit_result', { result })
            const last = yield* submit('ask', { questions: [port] })
            yield* TestClock.adjust(1000)
            assert.deepStrictEqual(calls, ['submit_result'])
            yield* Deferred.succeed(release, undefined)
            assert.deepInclude(yield* Fiber.join(first), {
              fault: 'result_invalid',
            })
            assert.isTrue((yield* Fiber.join(second)).ok)
            assert.deepInclude(yield* Fiber.join(last), {
              fault: 'result_kept',
            })
            assert.deepStrictEqual(calls, [
              'submit_result',
              'submit_result',
              'ask',
            ])
            const done = yield* awaitTask(task, (t) => t.state === 'finished')
            assert.deepStrictEqual(done.runs[run]?.result, result)
            assert.lengthOf(sessions[0]?.messages ?? [], turn)
            assert.deepStrictEqual(
              (yield* eventsOf(task))
                .map((e) => e.type)
                .filter(
                  (type) =>
                    type.startsWith('result.') || type === 'question.asked',
                ),
              ['result.rejected', 'result.submitted'],
            )
          }),
        ),
    )

    it.effect('asks in order and receives both answers in the next turn', () =>
      withStore(() =>
        Effect.gen(function* () {
          const api = yield* inProcess
          const partial = yield* Deferred.make<readonly Liveness[]>()
          const { task, run, sessions, call, receipt } = yield* setup({
            heartbeat: (beat) =>
              Effect.tap(api.heartbeat(beat), (replies) =>
                Deferred.succeed(partial, replies),
              ),
          })
          assert.deepStrictEqual(
            yield* call('ask', { questions: [host, port] }),
            {
              ok: true,
              questions: [1, 2],
              message:
                'Asked as questions 1 and 2. End your turn now. The answers come in your next turn.',
            },
          )
          const waiting = yield* awaitTask(task, (t) => t.state === 'waiting')
          assert.strictEqual(waiting.runs[run]?.state, 'waiting')
          assert.deepStrictEqual(yield* payloads(task, 'question.asked'), [
            { number: 1, ...host },
            { number: 2, ...port },
          ])
          yield* answerQuestion({ task, ...by, question: 2, text: '8080' })
          yield* TestClock.adjust(1000)
          assert.deepStrictEqual(yield* Deferred.await(partial), [
            { run, attempt: 1, alive: true, steering: [] },
          ])
          assert.strictEqual(sessions[0]?.messages.length, 1)
          yield* answerQuestion({
            task,
            ...by,
            question: 1,
            text: 'api.example.org',
          })
          yield* TestClock.adjust(1000)
          yield* receipt(2)
          assert.match(
            sessions[0]?.messages[1] ?? '',
            /api\.example\.org[\s\S]+8080/,
          )
        }),
      ),
    )

    it.effect(
      'refuses a bad batch whole and accepts exactly 64 KiB of UTF-8 text',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task, call } = yield* start
            const longest = 'é'.repeat(32 * 1024)
            const ask = (questions: unknown[]) => call('ask', { questions })
            for (const questions of [
              [],
              [port, { text: '' }],
              [port, { text: 7 }],
              [port, { ...host, to: ['alice', 'alice'] }],
            ]) {
              assert.deepInclude(yield* ask(questions), {
                ok: false,
                fault: 'arguments',
              })
            }
            assert.deepInclude(yield* ask([port, { text: `${longest}a` }]), {
              ok: false,
              fault: 'limit',
            })
            assert.deepStrictEqual(
              yield* ask([port, { ...host, to: ['alice', 'carol'] }]),
              {
                ok: false,
                fault: 'cannot_be_asked',
                message:
                  'questions[1].to names carol, who cannot be asked. Name only people who can comment on the task, or leave out to.',
              },
            )
            assert.deepInclude(yield* ask([{ text: longest }]), {
              ok: true,
              questions: [1],
            })
            assert.deepStrictEqual(yield* payloads(task, 'question.asked'), [
              { number: 1, text: longest },
            ])
          }),
        ),
    )

    it.effect('counts open questions across batches of 11 and 19', () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, call } = yield* start
          for (const [first, length] of [
            [1, 11],
            [12, 19],
          ] as const) {
            const numbers = Array.from({ length }, (_, i) => first + i)
            const questions = numbers.map((n) => ({ text: `Keep item ${n}?` }))
            assert.deepInclude(yield* call('ask', { questions }), {
              ok: true,
              questions: numbers,
            })
          }
          assert.deepStrictEqual(yield* call('ask', { questions: [port] }), {
            ok: false,
            fault: 'limit',
            message:
              'A run has at most 30 open questions. It has 30 open, and this call asks 1.',
          })
          assert.lengthOf(yield* payloads(task, 'question.asked'), 30)
          yield* answerQuestion({ task, ...by, question: 1, text: 'Yes.' })
          assert.deepInclude(yield* call('ask', { questions: [port] }), {
            ok: true,
            questions: [31],
          })
        }),
      ),
    )

    it.effect(
      'corrects a typed result in the same turn and supersedes open questions',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task, run, sessions, call } = yield* start
            assert.isTrue((yield* call('ask', { questions: [port] })).ok)
            const errors = [{ path: '/plan', message: 'must be string' }]
            assert.deepInclude(
              yield* call('submit_result', { result: { plan: 7 } }),
              {
                ok: false,
                fault: 'result_invalid',
                errors,
              },
            )
            const result = { plan: 'Use port 8080.' }
            assert.isTrue((yield* call('submit_result', { result })).ok)
            assert.deepInclude(yield* call('ask', { questions: [host] }), {
              ok: false,
              fault: 'result_kept',
            })
            yield* TestClock.adjust(1000)
            const done = yield* awaitTask(task, (t) => t.state === 'finished')
            assert.strictEqual(sessions[0]?.messages.length, 1)
            assert.deepStrictEqual(done.runs[run]?.result, result)
            assert.strictEqual(done.questions[1]?.state, 'skipped')
            assert.isUndefined(done.questions[2])
            assert.deepStrictEqual(yield* payloads(task, 'result.rejected'), [
              { errors },
            ])
          }),
        ),
    )

    it.effect(
      'takes neither questions nor invalid results before redirect confirmation',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task, run, call } = yield* start
            yield* redirectTask({ task, run, ...by, text: 'Use HTTPS.' })
            const pending = { ok: false, fault: 'redirect_pending' } as const
            assert.deepInclude(
              yield* call('ask', { questions: [host] }),
              pending,
            )
            assert.deepInclude(
              yield* call('submit_result', { result: { plan: 7 } }),
              pending,
            )
            assert.isEmpty(
              (yield* eventsOf(task)).filter(
                (e) =>
                  e.type === 'question.asked' || e.type === 'result.rejected',
              ),
            )
          }),
        ),
    )
  })
}
