import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { ToolServer } from '../../src/runner/tools.ts'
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
    const start = Effect.gen(function* () {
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
      const started = yield* Deferred.make<EngineTools>()
      // Keep each turn open until the test advances the clock.
      const { sessions } = yield* runWithFakes(
        [{ type: 'wait', duration: 1000 }],
        {
          server:
            path === 'http' ? yield* ToolServer.http : ToolServer.inProcess,
          adapter: (fake) => ({
            ...fake,
            engineTools: path,
            start: (spec) =>
              Effect.tap(fake.start(spec), () =>
                Deferred.succeed(started, spec.tools),
              ),
          }),
        },
      )
      const tools = yield* Deferred.await(started)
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
      yield* untilTask(task, () => sessions[0]?.messages.length === 1)
      return { task, run, sessions, call }
    })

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
