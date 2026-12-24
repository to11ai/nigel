import { assert } from '@effect/vitest'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Effect, Queue } from 'effect'
import type {
  EngineTools,
  HarnessAdapter,
  Session,
  SessionSpec,
} from '../../src/harness/types.ts'
import type { ToolReply } from '../../src/runs/tool-call.ts'
import { runWithFakes } from './execution.ts'
import { awaiting } from './receipts.ts'

export const connect = Effect.fnUntraced(function* (
  address: string,
  token: string,
) {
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

// Build the expected marks with the fresh token of this reply.
export const marks = (sample: string) => {
  const token =
    /^<data level="(?:agent|external)" token="([a-f0-9]{32})">/.exec(
      sample,
    )?.[1]
  assert.isDefined(token)
  return (text: string, level = 'agent') =>
    `<data level="${level}" token="${token}">\n${text}\n</data token="${token}">`
}

export const toolCaller = Effect.fnUntraced(function* (
  path: 'call' | 'http',
  tools: EngineTools,
) {
  if (path === 'call') return tools.call
  const client = yield* connect(tools.address, tools.token)
  yield* Effect.promise(() => client.listTools())
  return Effect.fnUntraced(function* (
    name: string,
    args: Record<string, unknown>,
  ) {
    const reply = yield* Effect.promise(() =>
      client.callTool({ name, arguments: args }),
    )
    assert.lengthOf(reply.content, 1)
    const [block] = reply.content
    if (block?.type !== 'text') return assert.fail('expected a tool reply')
    const body: ToolReply = JSON.parse(block.text)
    assert.strictEqual(reply.isError, !body.ok)
    return body
  })
})

export const sessionReceipts = Effect.gen(function* () {
  const handles = yield* Queue.unbounded<{
    spec: SessionSpec
    received: Effect.Effect<string>
  }>()
  const track = Effect.fnUntraced(function* <S extends Session>(
    spec: SessionSpec,
    session: S,
  ) {
    const messages = yield* Queue.unbounded<string>()
    yield* Queue.offer(handles, { spec, received: Queue.take(messages) })
    return {
      ...session,
      send: (text: string, id: string) =>
        Effect.tap(session.send(text, id), (way) =>
          way === 'next_turn' ? Queue.offer(messages, id) : Effect.void,
        ),
    }
  })
  const next = Effect.gen(function* () {
    const { spec, received } = yield* Queue.take(handles)
    const key = `${spec.env.NIGEL_RUN_ID}:${spec.env.NIGEL_ATTEMPT}:message:`
    const receipt = (n: number) =>
      Effect.map(awaiting(`${key}${n}`, received), (id) =>
        assert.strictEqual(id, `${key}${n}`),
      )
    return { spec, receipt }
  })
  const nextPrompt = Effect.gen(function* () {
    const { receipt } = yield* next
    yield* receipt(1)
    return receipt
  })
  return { track, next, nextPrompt }
})

// Why: a plain turn can finish even if the harness never answers send.
// Wrap the fake before the caller installs its own inspection method.
export const runPrompted = Effect.fnUntraced(function* (
  steps: Parameters<typeof runWithFakes>[0],
  options: Pick<
    NonNullable<Parameters<typeof runWithFakes>[1]>,
    'adapter' | 'harness' | 'overrides' | 'blobs' | 'answer'
  > = {},
) {
  const { track, nextPrompt } = yield* sessionReceipts
  const runner = yield* runWithFakes(steps, {
    ...options,
    adapter: (fake) => {
      const tracked: HarnessAdapter = {
        ...fake,
        start: (spec) =>
          Effect.flatMap(fake.start(spec), (session) => track(spec, session)),
      }
      return options.adapter?.(tracked) ?? tracked
    },
  })
  const receipt = yield* nextPrompt
  return { ...runner, receipt, nextPrompt }
})

export const toolSessions = Effect.fnUntraced(function* (
  path: 'call' | 'http',
) {
  const sessions = yield* sessionReceipts
  const next = Effect.gen(function* () {
    const { spec, receipt } = yield* sessions.next
    // Why: HTTP discovery must finish before the runner sends the prompt.
    const call = yield* toolCaller(path, spec.tools)
    yield* receipt(1)
    return { ...spec, call, receipt }
  })
  return { track: sessions.track, next }
})
