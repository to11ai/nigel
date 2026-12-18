import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Deferred, Effect, Sink } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import type { Process } from '../../src/sandbox/types.ts'

export function releaseAfterNote(
  stdin: Process['stdin'],
  release: Deferred.Deferred<void>,
): Process['stdin'] {
  return Sink.fromTransform((pull, scope) => {
    let note = false
    // Why: local stdin pulls again only after the write callback succeeds.
    // The prompt echo itself can wait for the tool to return.
    return stdin.transform(
      Effect.gen(function* () {
        if (note) yield* Deferred.succeed(release, undefined)
        const frames = yield* pull
        note = frames.some((bytes) => {
          const frame = JSON.parse(Buffer.from(bytes).toString())
          return (
            frame.method === 'session/prompt' &&
            frame.params.idempotencyKey === 'note'
          )
        })
        return frames
      }),
      scope,
    )
  })
}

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
