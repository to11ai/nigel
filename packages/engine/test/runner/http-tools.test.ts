import { once } from 'node:events'
import { createServer } from 'node:net'
import { assert, it } from '@effect/vitest'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Deferred, Effect, Exit, Fiber, Queue, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  createProjectAndTask,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { withStore } from '../helpers/store.ts'

const connect = Effect.fnUntraced(function* (address: string, token: string) {
  const client = new Client({ name: 'fake', version: '1.0' })
  yield* Effect.addFinalizer(() => Effect.promise(() => client.close()))
  yield* Effect.promise(() =>
    client.connect(
      new StreamableHTTPClientTransport(new URL(address), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    ),
  )
  return client
})

const post = (address: string, token?: string) =>
  Effect.promise(async () => {
    const response = await fetch(address, {
      method: 'POST',
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'post_update', arguments: { text: 'Late' } },
      }),
    })
    await response.body?.cancel()
    return response.status
  })

it.effect(
  'no registration survives its scope, even when open finishes late',
  () =>
    Effect.gen(function* () {
      const address = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* ToolServer.http
          let calls = 0
          const open = server.open(() => {
            calls++
            return Effect.succeed({ ok: true, message: 'Posted' })
          })
          const active = yield* open
          assert.strictEqual(yield* post(active.address), 401)
          assert.strictEqual(yield* post(active.address, 'wrong'), 401)
          const closed = yield* Scope.make()
          yield* Scope.close(closed, Exit.void)
          const late = yield* Scope.provide(closed)(open)
          const tokens = [late.token]
          for (let i = 0; i < 10; i++) {
            const handle = yield* Effect.scoped(open)
            tokens.push(handle.token)
          }
          for (const token of tokens)
            assert.strictEqual(yield* post(late.address, token), 401)
          assert.strictEqual(calls, 0)
          return late.address
        }),
      )
      yield* Effect.promise(async () => {
        const listener = createServer()
        await once(
          listener.listen(Number(new URL(address).port), '127.0.0.1'),
          'listening',
        )
        await once(listener.close(), 'close')
      })
    }),
)

const call = Effect.fnUntraced(function* (
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const reply = yield* Effect.promise(() =>
    client.callTool({ name, arguments: args }),
  )
  const [content] = reply.content
  if (content?.type !== 'text')
    return yield* Effect.die('Expected a text reply')
  return { ...JSON.parse(content.text), isError: reply.isError }
})

it.effect(
  'one attempt can finish calls and release its place while another call waits',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const firstRun = yield* queuedRun(task)
        const started = yield* Queue.unbounded<EngineTools>()
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        const api = yield* inProcess
        yield* runWithFakes([{ type: 'hang' }], {
          places: 2,
          server: yield* ToolServer.http,
          adapter: (fake) => ({
            ...fake,
            engineTools: 'http',
            start: (spec) =>
              Effect.tap(fake.start(spec), () =>
                Queue.offer(started, spec.tools),
              ),
          }),
          overrides: {
            callTool: (input) =>
              Effect.gen(function* () {
                if (input.run === firstRun) {
                  yield* Deferred.succeed(held, undefined)
                  yield* Deferred.await(release)
                }
                return yield* api.callTool(input)
              }),
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                Deferred.succeed(confirmed, undefined),
              ),
          },
        })
        const first = yield* Queue.take(started)
        const other = yield* createTask(newTask(project))
        const run = yield* queuedRun(other.id)
        yield* TestClock.adjust(defaults.runner.claimMs)
        const second = yield* Queue.take(started)
        assert.strictEqual(first.address, second.address)
        assert.notStrictEqual(first.token, second.token)
        const a = yield* connect(first.address, first.token)
        const b = yield* connect(second.address, second.token)
        const ready = yield* Effect.forkChild(first.connected)
        const pending = yield* Effect.forkChild(
          call(a, 'post_update', { text: 'First' }),
        )
        yield* Deferred.await(held)
        yield* Effect.promise(() => b.listTools())
        yield* second.connected
        assert.isUndefined(ready.pollUnsafe())
        assert.deepInclude(
          yield* call(b, 'create_task', { project, title: 'Another' }),
          { isError: true, fault: 'unknown_tool' },
        )
        assert.deepInclude(
          yield* call(b, 'post_update', {
            text: 'Wrong',
            run: firstRun,
            attempt: 1,
          }),
          { isError: true, fault: 'arguments' },
        )
        const posted = {
          isError: false,
          ok: true,
          message: 'The update is posted.',
        }
        assert.deepStrictEqual(
          yield* call(b, 'post_update', { text: 'Second' }),
          posted,
        )
        yield* giveBack({ run, attempt: 1, activeMs: 0 })
        assert.deepInclude(yield* call(b, 'post_update', { text: 'Late' }), {
          isError: true,
          fault: 'lease_lost',
        })
        yield* Deferred.await(confirmed)
        assert.strictEqual(yield* post(second.address, second.token), 401)
        yield* TestClock.adjust(defaults.runner.claimMs)
        const next = yield* Queue.take(started)
        assert.strictEqual(next.address, second.address)
        assert.notStrictEqual(next.token, second.token)
        assert.strictEqual(yield* post(second.address, second.token), 401)
        const replacement = yield* connect(next.address, next.token)
        assert.deepStrictEqual(
          yield* call(replacement, 'post_update', { text: 'Replacement' }),
          posted,
        )
        assert.isUndefined(pending.pollUnsafe())
        yield* Deferred.succeed(release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(pending), posted)
        const updates = Effect.fnUntraced(function* (id: string) {
          return (yield* readThread(yield* Database, id))
            .filter((e) => e.type === 'update.posted')
            .map(({ run, attempt, payload }) => ({ run, attempt, payload }))
        })
        assert.deepStrictEqual(yield* updates(task), [
          { run: firstRun, attempt: 1, payload: { text: 'First' } },
        ])
        assert.deepStrictEqual(yield* updates(other.id), [
          { run, attempt: 1, payload: { text: 'Second' } },
          { run, attempt: 2, payload: { text: 'Replacement' } },
        ])
      }),
    ),
)

it.effect(
  'a runner defect gives the client only a generic protocol error',
  () =>
    Effect.gen(function* () {
      const server = yield* ToolServer.http
      const { address, token } = yield* server.open(() =>
        Effect.die(new Error('private runner detail')),
      )
      const client = yield* connect(address, token)
      const failure = yield* Effect.flip(
        Effect.tryPromise(() =>
          client.callTool({ name: 'get_task', arguments: {} }),
        ),
      )
      assert.instanceOf(failure.cause, Error)
      assert.strictEqual(failure.cause.message, 'Internal error')
      assert.propertyVal(failure.cause, 'code', -32603)
    }),
)

it.effect(
  'an HTTP session can call before discovery but receives its prompt only after listing tools',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a plan.
`)
        const { id } = yield* createTask(newTask(project))
        const started = yield* Deferred.make<EngineTools>()
        const api = yield* inProcess
        const calls: string[] = []
        const { sessions } = yield* runWithFakes(
          [{ type: 'call', name: 'submit_result', args: { result: {} } }],
          {
            server: yield* ToolServer.http,
            adapter: (fake) => ({
              ...fake,
              engineTools: 'http',
              start: (spec) =>
                Effect.tap(fake.start(spec), () =>
                  Deferred.succeed(started, spec.tools),
                ),
            }),
            overrides: {
              callTool: (input) => {
                calls.push(input.tool)
                return api.callTool(input)
              },
            },
          },
        )
        const { address, token, connected } = yield* Deferred.await(started)
        assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
        const ready = yield* Effect.forkChild(connected)
        const client = yield* connect(address, token)
        assert.isUndefined(ready.pollUnsafe())
        const list = (authorization: string, cursor: unknown) =>
          Effect.promise(() =>
            fetch(address, {
              method: 'POST',
              headers: {
                Authorization: authorization,
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 42,
                method: 'tools/list',
                params: { cursor },
              }),
            }),
          )
        assert.strictEqual(
          (yield* list('Bearer unknown', undefined)).status,
          401,
        )
        const failed = yield* list(`Bearer ${token}`, 42)
        assert.include(yield* Effect.promise(() => failed.text()), '"error"')
        assert.isUndefined(ready.pollUnsafe())
        for (const [name, fault, message] of [
          ['read_task', 'unknown_tool', 'nigel has no tool read_task'],
          [
            'post_update',
            'arguments',
            'post_update takes one argument, text, which holds the update',
          ],
        ] as const) {
          const refused = yield* Effect.promise(() =>
            client.callTool({ name, arguments: {} }),
          )
          assert.isTrue(refused.isError)
          assert.deepStrictEqual(refused.content, [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, fault, message }),
            },
          ])
        }
        assert.isUndefined(ready.pollUnsafe())
        const reply = yield* Effect.promise(() =>
          client.callTool({
            name: 'post_update',
            arguments: { text: 'Planning' },
          }),
        )
        assert.isFalse(reply.isError)
        assert.deepStrictEqual(reply.content, [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              message: 'The update is posted.',
            }),
          },
        ])
        assert.deepStrictEqual(calls, [
          'read_task',
          'post_update',
          'post_update',
        ])
        const updates = (yield* eventsOf(id)).filter(
          (e) => e.type === 'update.posted',
        )
        assert.deepStrictEqual(
          updates.map((e) => e.payload),
          [{ text: 'Planning' }],
        )
        assert.isUndefined(ready.pollUnsafe())
        assert.deepStrictEqual(sessions[0]?.messages, [])
        const listed = yield* Effect.promise(() => client.listTools())
        assert.deepStrictEqual(listed.tools, catalogue())
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.include(sessions[0]?.messages[0] ?? '', 'Write a plan.')
        assert.strictEqual(
          (yield* list(`Bearer ${token}`, undefined)).status,
          401,
        )
      }),
    ),
)
