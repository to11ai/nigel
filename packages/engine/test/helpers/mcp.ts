import { assert } from '@effect/vitest'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Effect } from 'effect'
import type { EngineTools } from '../../src/harness/types.ts'
import type { ToolReply } from '../../src/runs/tool-call.ts'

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
