import { once } from 'node:events'
import {
  type ClientRequest,
  IncomingMessage,
  request,
  ServerResponse,
} from 'node:http'
import { createServer, Socket } from 'node:net'
import { assert, it } from '@effect/vitest'
import type { Client } from '@modelcontextprotocol/client'
import { Deferred, Effect, Exit, Fiber, Logger, Queue, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { toolRoutes } from '../../src/runner/http-tools.ts'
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
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { connect } from '../helpers/mcp.ts'
import { firstPrompt } from '../helpers/receipts.ts'
import { withStore } from '../helpers/store.ts'

const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
})

const body = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'post_update', arguments: { text: 'é' } },
})

it.effect('checks the tool listener host and origin before dispatch', () =>
  Effect.gen(function* () {
    const server = yield* ToolServer.http
    let calls = 0
    const { address, token } = yield* server.open(() => {
      calls++
      return Effect.succeed({ ok: true, message: 'posted' })
    })
    const { host, origin } = new URL(address)
    const send = (Host: string, Origin: string) =>
      Effect.promise(
        () =>
          new Promise<number | undefined>((resolve, reject) => {
            const req = request(
              address,
              {
                method: 'POST',
                headers: { ...headers(token), Host, Origin },
              },
              (response) => {
                response.resume()
                resolve(response.statusCode)
              },
            )
            req.on('error', reject)
            req.end(body)
          }),
      )
    assert.equal(yield* send('127.0.0.1:1', origin), 403)
    assert.equal(yield* send(host, 'null'), 403)
    assert.equal(yield* send(host, 'https://example.org'), 403)
    assert.equal(calls, 0)
    assert.equal(yield* send(host, origin), 200)
    assert.equal(calls, 1)
  }),
)

it.effect.each(['Content-Length', 'chunked'])(
  'counts bytes before dispatch with %s',
  (encoding) =>
    Effect.gen(function* () {
      const server = yield* ToolServer.http
      let calls = 0
      const { address, token } = yield* server.open(() => {
        calls++
        return Effect.succeed({ ok: true, message: 'posted' })
      })
      for (const size of [8_388_608, 8_388_609]) {
        const status = yield* Effect.promise(
          () =>
            new Promise<number | undefined>((resolve, reject) => {
              const upload = request(
                address,
                {
                  method: 'POST',
                  headers: {
                    ...headers(token),
                    ...(encoding === 'chunked'
                      ? { 'Transfer-Encoding': 'chunked' }
                      : { 'Content-Length': size }),
                  },
                },
                (response) => {
                  response.resume()
                  response.on('end', () => resolve(response.statusCode))
                },
              )
              upload.on('error', reject)
              upload.write(body)
              upload.end(' '.repeat(size - Buffer.byteLength(body)))
            }),
        )
        assert.strictEqual(status, size === 8_388_608 ? 200 : 413)
        assert.strictEqual(calls, 1)
      }
    }),
)

const disconnect = (client: ClientRequest) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        client.once('close', resolve)
        client.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ECONNRESET') reject(error)
        })
        client.destroy()
      }),
  )

it.effect.each([4, 2])(
  'holds %d requests per attempt from upload through reply',
  (limit) =>
    Effect.gen(function* () {
      const server = yield* limit === 4
        ? ToolServer.http
        : ToolServer.httpWithLimit(limit)
      const started = Promise.withResolvers<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { address, token } = yield* server.open(() => {
        if (++calls === limit - 1) started.resolve()
        return Effect.as(Deferred.await(release), {
          ok: true,
          message: 'posted',
        } as const)
      })
      const other = yield* server.open(() =>
        Effect.succeed({ ok: true, message: 'posted' }),
      )
      const post = (bearer: string, text = body) =>
        fetch(address, {
          method: 'POST',
          headers: headers(bearer),
          body: text,
        })
      const partial = request(address, {
        method: 'POST',
        headers: { ...headers(token), Expect: '100-continue' },
      })
      yield* Effect.addFinalizer(() =>
        partial.destroyed ? Effect.void : disconnect(partial),
      )
      partial.write('{')
      yield* Effect.promise(() => once(partial, 'continue'))
      const held = Array.from({ length: limit - 1 }, () =>
        post(token).then((r) => r.text()),
      )
      yield* Effect.promise(() => started.promise)
      const busy = yield* Effect.promise(() => post(token, '{'))
      assert.strictEqual(busy.status, 429)
      assert.strictEqual(yield* Effect.promise(() => busy.text()), 'busy')
      assert.strictEqual(
        (yield* Effect.promise(() => post(other.token))).status,
        200,
      )
      yield* disconnect(partial)
      for (let i = 0; i < 2; i++) {
        const bad = yield* Effect.promise(() => post(token, '{'))
        assert.strictEqual(bad.status, 400)
      }
      yield* Deferred.succeed(release, undefined)
      yield* Effect.promise(() => Promise.all(held))
      assert.strictEqual((yield* Effect.promise(() => post(token))).status, 200)
      assert.strictEqual(calls, limit)
    }),
)

it.effect('a disconnected call holds its place until it finishes', () =>
  Effect.gen(function* () {
    const server = yield* ToolServer.httpWithLimit(1)
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const finished = yield* Deferred.make<void>()
    let calls = 0
    const { address, token } = yield* server.open(() =>
      Effect.gen(function* () {
        if (++calls === 1) {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          yield* Deferred.succeed(finished, undefined)
        }
        return { ok: true, message: 'posted' } as const
      }),
    )
    const options = { method: 'POST', headers: headers(token) }
    const first = request(address, options)
    yield* Effect.addFinalizer(() =>
      first.destroyed ? Effect.void : disconnect(first),
    )
    first.end(body)
    yield* Deferred.await(started)
    yield* disconnect(first)
    const post = Effect.promise(() => fetch(address, { ...options, body }))
    const busy = yield* post
    assert.strictEqual(busy.status, 429)
    assert.strictEqual(yield* Effect.promise(() => busy.text()), 'busy')
    assert.strictEqual(calls, 1)
    yield* Deferred.succeed(release, undefined)
    yield* Deferred.await(finished)
    const next = yield* post
    assert.strictEqual(next.status, 200)
    assert.include(yield* Effect.promise(() => next.text()), 'posted')
    assert.strictEqual(calls, 2)
  }),
)

const post = (address: string, token?: string) =>
  Effect.promise(async () => {
    const response = await fetch(address, {
      method: 'POST',
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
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
  'the route separates method, protocol and engine refusals without client validation',
  () =>
    Effect.gen(function* () {
      const { app, open } = toolRoutes()
      const replies = [
        { ok: false, fault: 'unknown_tool', message: 'unknown' },
        { ok: false, fault: 'arguments', message: 'expected text' },
        { ok: false, fault: 'limit', message: 'no more updates' },
        {
          ok: false,
          fault: 'result_invalid',
          message: 'invalid',
          errors: [{ path: '/items/2', message: 'expected number' }],
        },
        { ok: true, message: 'posted' },
      ] as const
      const calls: unknown[] = []
      const { token } = yield* open('/mcp', (name, args) => {
        calls.push([name, args])
        return Effect.succeed(
          replies[calls.length - 1] ?? assert.fail('unexpected dispatch'),
        )
      })
      const send = (method: string, payload?: unknown) =>
        Effect.promise(async () => {
          const incoming = new IncomingMessage(new Socket())
          const outgoing = new ServerResponse(incoming)
          const response = await app.request(
            '/mcp',
            { method, headers: headers(token), body: JSON.stringify(payload) },
            { incoming, outgoing },
          )
          const text = await response.text()
          outgoing.emit('close')
          return { status: response.status, text }
        })
      for (const method of ['GET', 'DELETE', 'PUT'])
        assert.strictEqual((yield* send(method)).status, 405)
      const rpc = { jsonrpc: '2.0', id: 1 }
      assert.include(
        (yield* send('POST', { ...rpc, method: 7 })).text,
        '"error"',
      )
      assert.include(
        (yield* send('POST', { ...rpc, method: 'unknown' })).text,
        '"code":-32601',
      )
      assert.isEmpty(calls)
      for (const [name, args] of [
        ['missing', {}],
        ['post_update', { text: 1 }],
        ['post_update', { text: 'more' }],
        ['submit_result', { result: {} }],
        ['post_update', { text: 'ok' }],
      ] as const) {
        const reply =
          replies[calls.length] ?? assert.fail('unexpected dispatch')
        const { text } = yield* send('POST', {
          ...rpc,
          method: 'tools/call',
          params: { name, arguments: args },
        })
        assert.deepStrictEqual(calls.at(-1), [name, args])
        assert.include(text, `"isError":${!reply.ok}`)
        assert.include(text, JSON.stringify(JSON.stringify(reply)))
      }
    }),
)

it.effect(
  'a runner defect gives the client only a generic protocol error',
  () =>
    Effect.gen(function* () {
      const server = yield* ToolServer.httpWithLimit(1)
      const logs: unknown[] = []
      const defect = new Error('private runner detail')
      const { address, token } = yield* server
        .open((name) =>
          name === 'get_task'
            ? Effect.die(defect)
            : Effect.succeed({ ok: true, message: 'posted' }),
        )
        .pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(message)
              }),
            ]),
          ),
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
      assert.include(logs.flat(), defect)
      const next = yield* Effect.promise(() =>
        client.callTool({ name: 'post_update', arguments: { text: 'ok' } }),
      )
      assert.isFalse(next.isError)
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
        const prompt = firstPrompt(yield* queuedRun(id), 1)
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
                Effect.tap(prompt.adapter(fake).start(spec), () =>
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
        yield* prompt.accepted
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.include(sessions[0]?.messages[0] ?? '', 'Write a plan.')
        assert.strictEqual(
          (yield* list(`Bearer ${token}`, undefined)).status,
          401,
        )
      }),
    ),
)
