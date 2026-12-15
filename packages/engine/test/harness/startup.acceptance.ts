import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Stream } from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

const model = Effect.gen(function* () {
  let inference = 0
  let listings = 0
  const received = yield* Deferred.make<string>()
  const withTools = yield* Deferred.make<string>()
  const discovery = yield* Deferred.make<void>()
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
      if (JSON.parse(body).tools?.length)
        Deferred.doneUnsafe(withTools, Effect.succeed(body))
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
    withTools: Deferred.await(withTools),
    discovery: Deferred.await(discovery),
    listings: () => listings,
    quiet: () => assert.strictEqual(inference, 0, 'inference before send'),
  }
})

const start = Effect.fnUntraced(function* (
  url: string,
  tools: EngineTools,
  model?: string,
  literal?: 'append' | 'fallback' | 'control',
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  )
  const provider = yield* localSandboxProvider({ root })
  const sandbox = yield* provider.create({ id: 'startup' })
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

const standing = ' \t/clear @note\n  Keep “λ” and `a = "b"`.'
const message =
  '/init @note ./note alice@example.com @acme/api@1.2.3\n\t`echo "茶"`  \n'

it.live.each(['append', 'fallback', 'control'] as const)(
  'Claude literal input: %s',
  (mode) =>
    Effect.gen(function* () {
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
      assert.strictEqual(yield* session.send(message, 'first'), 'next_turn')
      const turn = JSON.parse(yield* endpoint.withTools)
      const input = JSON.stringify(turn.messages)
      if (mode === 'control') {
        assert.include(input, 'Called the Read tool')
        assert.include(input, 'private orchard')
        return
      }
      assert.isEmpty(calls)
      assert.notInclude(input, 'Called the Read tool')
      assert.notInclude(input, 'private orchard')
      assert.notInclude(input, '<command-name>')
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
