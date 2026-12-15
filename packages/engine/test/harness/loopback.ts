import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

export const listen = Effect.fnUntraced(function* (server: Server) {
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
  return `http://127.0.0.1:${address.port}`
})

export const freshSandbox = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  )
  const provider = yield* localSandboxProvider({ root })
  return yield* provider.create({ id: 'attempt' })
})
