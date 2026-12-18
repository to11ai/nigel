import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Deferred, Effect, Sink } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import type { Process } from '../../src/sandbox/types.ts'

export function qualification(input: NodeJS.ProcessEnv) {
  const origin = input.ANTHROPIC_BASE_URL
  const model = input.NIGEL_LIVE_CLAUDE_MODEL
  const port =
    origin && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1]
  if (!origin || !port || Number(port) > 65535)
    throw new Error('Expected a loopback gateway at http://127.0.0.1:<port>.')
  if (
    !model?.trim() ||
    input.NIGEL_LIVE_ANTHROPIC_API_KEY !== 'dummy' ||
    input.ANTHROPIC_API_KEY ||
    input.ANTHROPIC_AUTH_TOKEN ||
    input.CLAUDE_CODE_OAUTH_TOKEN
  )
    throw new Error(
      'Qualification requires an explicit model picker and only the dummy credential.',
    )
  return {
    model,
    env: { ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: 'dummy' },
  }
}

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
