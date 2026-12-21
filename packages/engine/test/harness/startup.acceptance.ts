import { createServer, type ServerResponse } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import type { EngineTools, HarnessEvent } from '../../src/harness/types.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import { freshSandbox, listen } from './loopback.ts'

const model = Effect.gen(function* () {
  let inference = 0
  let listings = 0
  const received = yield* Deferred.make<string>()
  const withTools = yield* Queue.unbounded<string>()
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
      // Why: a title request can arrive before the turn. Count both.
      if (JSON.parse(body).tools?.length) Queue.offerUnsafe(withTools, body)
      if (respond) return respond(response, inference)
      response.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Scripted stop' },
        }),
      )
    })
  })
  return {
    url: yield* listen(server),
    received: Deferred.await(received),
    withTools: Queue.take(withTools),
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
  literal?: 'append' | 'fallback' | 'control',
) {
  const sandbox = yield* freshSandbox
  if (literal) yield* sandbox.writeFile('note', Buffer.from('private orchard'))
  const adapter = yield* claudeCodeAdapter(startAcpSession)
  const session = yield* adapter.start({
    sandbox: {
      ...sandbox,
      spawn: Effect.fnUntraced(function* (command, options) {
        if (literal === 'control')
          return yield* sandbox.spawn(command, {
            ...options,
            env: { ...options.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '0' },
          })
        const peer = yield* sandbox.spawn(command, options)
        if (literal !== 'fallback') return peer
        // Hide only the append capability. The same wrapper processes the prompt.
        return {
          ...peer,
          stdout: peer.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.map((line) => {
              const frame = JSON.parse(line)
              delete frame.result?.capabilities?.session?.systemPrompt
              return Buffer.from(`${JSON.stringify(frame)}\n`)
            }),
          ),
        }
      }),
    },
    tools,
    model,
    instructions: literal ? standing : 'Check',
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

function finish(response: ServerResponse, turn: number) {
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
}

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
        finish(response, turn)
      })
      const open = yield* listenForTools()
      const tools = yield* open(() => Effect.die('unexpected call'))
      const session = yield* start(endpoint.url, tools, 'sonnet')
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
            return { reason: event.reason, delivered: event.delivered, reports }
        }
      })
      // Keep the whole exchange below the wrapper's title request threshold.
      assert.strictEqual(yield* session.send('A', 'first'), 'next_turn')
      const first = yield* read
      assert.strictEqual(yield* session.send('B', 'second'), 'next_turn')
      const second = yield* read
      assert.strictEqual(yield* session.send('C', 'third'), 'next_turn')
      yield* Deferred.await(third)
      yield* session.interrupt()
      const last = yield* read
      assert.deepStrictEqual(
        [first.delivered, second.delivered, last.delivered],
        [1, 2, 3],
      )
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

const standing = ' \t/clear @note\n  Keep “λ” and `a = "b"`.'
const message =
  '/init @note ./note alice@example.com @acme/api@1.2.3\n\t`echo "茶"`  \n'

const literalSession = Effect.fnUntraced(function* (
  mode: 'append' | 'fallback' | 'control',
) {
  const endpoint = yield* model
  const open = yield* listenForTools()
  const calls: string[] = []
  const tools = yield* open((name) => {
    calls.push(name)
    return Effect.die('unexpected call')
  })
  const session = yield* start(endpoint.url, tools, 'sonnet', mode)
  assert.isDefined(session.ready)
  yield* session.ready
  const check = (input: string) => {
    if (mode === 'control') {
      assert.include(input, 'Called the Read tool')
      assert.include(input, 'private orchard')
      return
    }
    assert.isEmpty(calls)
    assert.notInclude(input, 'Called the Read tool')
    assert.notInclude(input, 'private orchard')
    assert.notInclude(input, '<command-name>')
  }
  return { session, endpoint, check }
})

it.live.each([
  { path: 'reminder', mode: 'append' },
  { path: 'redirect', mode: 'append' },
  { path: 'reminder', mode: 'control' },
  { path: 'redirect', mode: 'control' },
] as const)('Claude literal follow-up: $path ($mode)', ({ path, mode }) =>
  Effect.gen(function* () {
    const { session, endpoint, check } = yield* literalSession(mode)
    const ends = yield* Queue.unbounded<string>()
    yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) =>
        event.type === 'turn_end'
          ? Queue.offer(ends, event.reason)
          : Effect.void,
      ),
    )
    endpoint.script((response, turn) => {
      if (turn !== 1 || path === 'reminder') finish(response, turn)
    })
    assert.strictEqual(yield* session.send('A', 'first'), 'next_turn')
    yield* endpoint.withTools
    if (path === 'redirect') yield* session.interrupt()
    assert.strictEqual(
      yield* Queue.take(ends),
      path === 'redirect' ? 'cancelled' : 'end',
    )
    assert.strictEqual(yield* session.send(message, path), 'next_turn')
    const turn = JSON.parse(yield* endpoint.withTools)
    assert.strictEqual(yield* Queue.take(ends), 'end')
    const input = JSON.stringify(turn.messages)
    check(input)
    if (mode === 'control') return
    const user = turn.messages.findLast(
      (entry: { role: string }) => entry.role === 'user',
    )
    // Why: after cancellation the wrapper groups both sends in one user entry.
    assert.deepInclude(user.content.at(-1), {
      type: 'text',
      text: `Literal text follows:\n${message}`,
    })
    assert.lengthOf(input.split('/init @note'), 2)
  }),
)

it.live.each(['append', 'fallback', 'control'] as const)(
  'Claude literal input: %s',
  (mode) =>
    Effect.gen(function* () {
      const { session, endpoint, check } = yield* literalSession(mode)
      assert.strictEqual(yield* session.send(message, 'first'), 'next_turn')
      const turn = JSON.parse(yield* endpoint.withTools)
      const input = JSON.stringify(turn.messages)
      check(input)
      if (mode === 'control') return
      const system = turn.system
        .map((block: { text: string }) => block.text)
        .join('\n')
      assert.strictEqual(system.includes(standing), mode === 'append')
      assert.strictEqual(input.includes('/clear @note'), mode === 'fallback')
      const expected = mode === 'append' ? message : `${standing}\n\n${message}`
      const blocks = turn.messages.flatMap(
        (entry: { content: unknown }) => entry.content,
      )
      assert.deepInclude(blocks, {
        type: 'text',
        text: `Literal text follows:\n${expected}`,
      })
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
    assert.sameMembers(
      turn.tools.map((tool: { name: string }) => tool.name),
      [
        'Read',
        'Write',
        'Edit',
        'Bash',
        ...catalogue().map(({ name }) => `mcp__nigel__${name}`),
      ],
    )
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

it.live.each(['not-a-model', 'claude-sonnet-5-5'])(
  'Claude rejects unlisted model %s without inference',
  (id) =>
    Effect.gen(function* () {
      const endpoint = yield* model
      const open = yield* listenForTools()
      const tools = yield* open(() => Effect.die('unexpected call'))
      const failure = yield* Effect.flip(
        Effect.scoped(start(endpoint.url, tools, id)),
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
