import { assert, it } from '@effect/vitest'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Deferred, Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { applyProcess, eventsOf, newTask } from '../helpers/engine.ts'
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
