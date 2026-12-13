import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Effect } from 'effect'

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
