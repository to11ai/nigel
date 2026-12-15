import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Queue, Sink, Stream } from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import type { EngineTools, HarnessEvent } from '../../src/harness/types.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import type { Sandbox } from '../../src/sandbox/types.ts'

const model = Effect.gen(function* () {
  let inference = 0
  let listings = 0
  const received = yield* Deferred.make<string>()
  const discovery = yield* Deferred.make<void>()
  let respond: ((response: ServerResponse, turn: number) => void) | undefined
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0]
    if (path === '/v1/models') listings++
    if (path === '/stall') {
      request.resume()
      Deferred.doneUnsafe(discovery, Effect.void)
      return
    }
    if (path !== '/v1/messages') {
      request.resume()
      response.writeHead(404).end()
      return
    }
    inference++
    let body = ''
    request.setEncoding('utf8').on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      if (!body) return response.writeHead(400).end()
      Deferred.doneUnsafe(received, Effect.succeed(body))
      if (respond) return respond(response, inference)
      response.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Scripted stop' },
        }),
      )
    })
  })
  yield* Effect.acquireRelease(
    Effect.promise(() => once(server.listen(0, '127.0.0.1'), 'listening')),
    () =>
      Effect.promise(() => {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        return closed
      }),
  )
  const address = server.address()
  if (!address || typeof address === 'string')
    return yield* Effect.die('Expected TCP')
  return {
    url: `http://127.0.0.1:${address.port}`,
    received: Deferred.await(received),
    discovery: Deferred.await(discovery),
    listings: () => listings,
    script: (reply: NonNullable<typeof respond>) => {
      respond = reply
    },
    requests: () => inference,
    quiet: () => assert.strictEqual(inference, 0, 'inference before send'),
  }
})

const start = Effect.fnUntraced(function* (
  url: string,
  tools: EngineTools,
  model?: string,
  drive?: (sandbox: Sandbox) => Sandbox,
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  )
  const provider = yield* localSandboxProvider({ root })
  const sandbox = yield* provider.create({ id: 'startup' })
  const adapter = yield* claudeCodeAdapter(startAcpSession)
  const session = yield* adapter.start({
    sandbox: drive ? drive(sandbox) : sandbox,
    tools,
    model,
    instructions: 'Check',
    delegation: false,
    env: {
      HOME: sandbox.home,
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'local-script-only',
    },
  })
  yield* Effect.forkScoped(Stream.runDrain(session.raw))
  return session
})

// The adapter supports the first prompt. Drive further turns on the same
// wire and consume only the replies to the test's own requests.
const driver = Effect.gen(function* () {
  const input = yield* Queue.unbounded<Uint8Array>()
  let sessionId: string
  function forward(bytes: Uint8Array) {
    const frame = JSON.parse(Buffer.from(bytes).toString())
    if (frame.method === 'session/prompt') sessionId = frame.params.sessionId
    return Queue.offer(input, bytes)
  }
  const drive = (sandbox: Sandbox): Sandbox => ({
    ...sandbox,
    spawn: Effect.fnUntraced(function* (command, options) {
      const peer = yield* sandbox.spawn(command, options)
      yield* Effect.forkScoped(Stream.run(Stream.fromQueue(input), peer.stdin))
      return {
        ...peer,
        stdin: Sink.forEach(forward),
        stdout: peer.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter(
            (line) => !String(JSON.parse(line).id).startsWith('test-'),
          ),
          Stream.map((line) => `${line}\n`),
          Stream.encodeText,
        ),
      }
    }),
  })
  const write = (frame: object) =>
    Queue.offer(
      input,
      Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`),
    )
  return {
    drive,
    prompt: (text: string) =>
      write({
        id: `test-${text}`,
        method: 'session/prompt',
        params: {
          sessionId,
          idempotencyKey: text,
          prompt: [{ type: 'text', text }],
        },
      }),
    cancel: () => write({ method: 'session/cancel', params: { sessionId } }),
  }
})

it.live(
  'Claude reports model deltas across unequal turns and an interruption',
  () =>
    Effect.gen(function* () {
      const endpoint = yield* model
      const third = yield* Deferred.make<void>()
      endpoint.script((response, turn) => {
        if (turn === 3) {
          Deferred.doneUnsafe(third, Effect.void)
          return
        }
        const usage =
          turn === 1
            ? {
                input_tokens: 11,
                output_tokens: 5,
                cache_read_input_tokens: 29,
                cache_creation_input_tokens: 17,
              }
            : {
                input_tokens: 7,
                output_tokens: 13,
                cache_read_input_tokens: 37,
                cache_creation_input_tokens: 3,
              }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const emit = (type: string, fields = {}) =>
          response.write(
            `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
          )
        emit('message_start', {
          message: {
            id: `msg_${turn}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [],
            stop_reason: null,
            usage: { ...usage, output_tokens: 0 },
          },
        })
        emit('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        })
        emit('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: 'Y' },
        })
        emit('content_block_stop', { index: 0 })
        emit('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: usage.output_tokens },
        })
        emit('message_stop')
        response.end()
      })
      const open = yield* listenForTools()
      const tools = yield* open(() => Effect.die('unexpected call'))
      const wire = yield* driver
      const session = yield* start(endpoint.url, tools, 'sonnet', wire.drive)
      assert.isDefined(session.ready)
      yield* session.ready
      const events = yield* Queue.unbounded<HarnessEvent>()
      yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) =>
          Queue.offer(events, event),
        ),
      )
      const read = Effect.gen(function* () {
        const reports = []
        while (true) {
          const event = yield* Queue.take(events)
          if (event.type === 'usage') reports.push(event)
          if (event.type === 'turn_end')
            return { reason: event.reason, reports }
        }
      })
      // Keep the whole exchange below the wrapper's title request threshold.
      yield* session.send('A', 'first')
      const first = yield* read
      yield* wire.prompt('B')
      const second = yield* read
      yield* wire.prompt('C')
      yield* Deferred.await(third)
      yield* wire.cancel()
      const last = yield* read
      assert.deepStrictEqual(
        [first.reason, second.reason, last.reason],
        ['end', 'end', 'cancelled'],
      )
      const modelId = 'claude-sonnet-5-5'
      for (const [turn, input, output, read, write, used, usd] of [
        [first, 11, 5, 29, 17, 62, 0.0001174],
        [second, 7, 13, 37, 3, 60, 0.0002726],
      ] as const) {
        assert.deepStrictEqual(
          turn.reports.flatMap((event) => event.tokens ?? []),
          [
            { model: modelId, kind: 'input', count: input },
            { model: modelId, kind: 'output', count: output },
            { model: modelId, kind: 'cache_read', count: read },
            { model: modelId, kind: 'cache_write', count: write },
          ],
        )
        assert.isFalse(turn.reports.some((event) => event.partial))
        const snapshot = turn.reports.findLast((event) => event.cost)
        assert.strictEqual(snapshot?.context?.used, used)
        assert.closeTo(snapshot?.cost?.usd ?? 0, usd, 1e-12)
      }
      assert.deepStrictEqual(
        last.reports.flatMap((event) => event.tokens ?? []),
        [],
      )
      assert.isTrue(last.reports.some((event) => event.partial))
      assert.strictEqual(endpoint.requests(), 3)
    }),
)

it.live('Claude discovers the engine tools without inference until send', () =>
  Effect.gen(function* () {
    const endpoint = yield* model
    const open = yield* listenForTools()
    const tools = yield* open(() => Effect.die('unexpected call'))
    const session = yield* start(endpoint.url, tools, 'sonnet')
    yield* tools.connected
    assert.isDefined(session.ready)
    yield* session.ready
    endpoint.quiet()
    // Why short: the wrapper can request a title for ten or more characters.
    assert.strictEqual(yield* session.send('Orchard', 'first'), 'next_turn')
    const turn = JSON.parse(yield* endpoint.received)
    assert.isNotEmpty(turn.tools)
    assert.include(JSON.stringify(turn.messages), 'Orchard')
  }),
)

it.live('Claude makes no inference when discovery stalls', () =>
  Effect.gen(function* () {
    const endpoint = yield* model
    const tools = {
      address: `${endpoint.url}/stall`,
      token: 'test',
      tools: catalogue(),
      connected: Effect.never,
      call: () => Effect.die('unexpected call'),
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* start(endpoint.url, tools)
        assert.isDefined(session.ready)
        yield* endpoint.discovery
        assert.strictEqual(
          yield* session.send('Early', 'early'),
          'not_delivered',
        )
        const failure = yield* Effect.flip(
          Effect.timeout(session.ready, '1 second'),
        )
        assert.strictEqual(failure._tag, 'TimeoutError')
      }),
    )
    endpoint.quiet()
  }),
)

it.live('Claude makes no inference when model selection fails startup', () =>
  Effect.gen(function* () {
    const endpoint = yield* model
    const open = yield* listenForTools()
    const tools = yield* open(() => Effect.die('unexpected call'))
    const failure = yield* Effect.flip(
      Effect.scoped(start(endpoint.url, tools, 'not-a-model')),
    )
    assert.strictEqual(failure.reason, 'protocol')
    endpoint.quiet()
  }),
)

it.live('the endpoint distinguishes model discovery from early inference', () =>
  Effect.gen(function* () {
    const endpoint = yield* model
    yield* Effect.promise(() => fetch(`${endpoint.url}/v1/models`))
    assert.strictEqual(endpoint.listings(), 1)
    endpoint.quiet()
    yield* Effect.promise(() =>
      fetch(`${endpoint.url}/v1/messages?beta=true`, { method: 'POST' }),
    )
    assert.throws(endpoint.quiet, /inference before send/)
  }),
)
