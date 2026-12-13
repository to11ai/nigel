import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { NoAnswerError } from '../../src/store/database.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { connect } from '../helpers/mcp.ts'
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
      const started = yield* Queue.unbounded<EngineTools>()
      const accepted = yield* Queue.unbounded<void>()
      const server =
        path === 'http' ? yield* ToolServer.http : ToolServer.inProcess
      // Keep each turn open until the test advances the clock.
      const { sessions } = yield* runWithFakes([{ type: 'wait', duration }], {
        overrides,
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
            Effect.tap(fake.start(spec), () =>
              Queue.offer(started, spec.tools),
            ),
        }),
      })
      const next = Effect.gen(function* () {
        const tools = yield* Queue.take(started)
        let call: (
          name: string,
          args: Record<string, unknown>,
        ) => ReturnType<EngineTools['call']> = tools.call
        if (path === 'http') {
          const client = yield* connect(tools.address, tools.token)
          yield* Effect.promise(() => client.listTools())
          call = Effect.fnUntraced(function* (name, args) {
            const reply = yield* Effect.promise(() =>
              client.callTool({ name, arguments: args }),
            )
            assert.lengthOf(reply.content, 1)
            const [block] = reply.content
            if (block?.type !== 'text')
              return assert.fail('expected a tool reply')
            const body = JSON.parse(block.text)
            assert.strictEqual(reply.isError, !body.ok)
            return body
          })
        }
        return { tools, call }
      })
      const { tools, call } = yield* next
      yield* untilTask(task, () => sessions[0]?.messages.length === 1)
      const submit = Effect.fnUntraced(function* (
        name: string,
        args: Record<string, unknown>,
      ) {
        const reply = yield* Effect.forkChild(call(name, args))
        yield* Queue.take(accepted)
        return reply
      })
      return { task, run, sessions, call, submit, tools, project, next }
    })
    const start = setup({})

    it.effect(
      'closing an attempt interrupts its active call and drops its queue without stopping another attempt',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const api = yield* inProcess
            const entered = yield* Deferred.make<void>()
            const interrupted = yield* Deferred.make<void>()
            const calls: string[] = []
            const { task, run, submit, project, next } = yield* setup(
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
            yield* cancelTask({ task, ...by })
            yield* untilTask(task, (t) => t.runs[run]?.over === true)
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
            const { task, tools, call, sessions } = yield* setup({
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
            yield* untilTask(task, () => sessions[0]?.messages.length === 2)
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
            const { task, run, sessions, submit } = yield* setup({
              callTool: Effect.fnUntraced(function* (input) {
                calls.push(input.tool)
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return yield* api.callTool(input)
              }),
            })
            // Leave the first turn empty to exercise the reminder turn too.
            if (turn === 2) {
              yield* untilTask(task, () => sessions[0]?.messages.length === 2)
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
            const done = yield* untilTask(task, (t) => t.state === 'finished')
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
          const { task, run, sessions, call } = yield* start
          assert.deepStrictEqual(
            yield* call('ask', { questions: [host, port] }),
            {
              ok: true,
              questions: [1, 2],
              message:
                'Asked as questions 1 and 2. End your turn now. The answers come in your next turn.',
            },
          )
          const waiting = yield* untilTask(task, (t) => t.state === 'waiting')
          assert.strictEqual(waiting.runs[run]?.state, 'waiting')
          assert.deepStrictEqual(yield* payloads(task, 'question.asked'), [
            { number: 1, ...host },
            { number: 2, ...port },
          ])
          yield* answerQuestion({ task, ...by, question: 2, text: '8080' })
          yield* TestClock.adjust('2 seconds')
          assert.strictEqual(sessions[0]?.messages.length, 1)
          yield* answerQuestion({
            task,
            ...by,
            question: 1,
            text: 'api.example.org',
          })
          yield* untilTask(task, () => sessions[0]?.messages.length === 2)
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
            const done = yield* untilTask(task, (t) => t.state === 'finished')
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
            const { task, call } = yield* start
            yield* redirectTask({ task, ...by, text: 'Use HTTPS.' })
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
