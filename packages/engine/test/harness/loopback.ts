import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Deferred, Effect, Sink } from 'effect'
import { engineTools } from '../../src/engine/tools.ts'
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

export const qualificationCalls = Effect.fnUntraced(function* (
  suffix?: string,
) {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const calls: unknown[] = []
  const refused: string[] = []
  let value: string | undefined
  let checking = false
  let invalid = false
  const call = Effect.fnUntraced(function* (name: string, input: unknown) {
    if (!invalid && !checking && name === 'get_task' && calls.length === 0) {
      if (isDeepStrictEqual(input, {})) {
        calls.push([name, input])
        yield* Deferred.succeed(started, undefined)
        if (suffix !== undefined) yield* Deferred.await(release)
        value = randomUUID()
        return { ok: true, message: value } as const
      }
      if (
        refused.length === 0 &&
        input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        (isDeepStrictEqual(input, { files: {} }) ||
          (Object.keys(input).length === 1 && !Object.hasOwn(input, 'files')))
      ) {
        // Why: both shapes must fail the engine decoder before any state read.
        checking = true
        const state = new Proxy(Object.create(null), {
          get() {
            throw new Error('Unexpected engine state access')
          },
        })
        const getTask = engineTools.get_task
        if (!getTask) return yield* Effect.die('Missing get_task')
        const { reply, appended } = yield* Effect.orDie(
          getTask(state, state, input),
        )
        if (!appended && !reply.ok && reply.fault === 'arguments') {
          refused.push(name)
          checking = false
          return reply
        }
      }
    }
    if (
      !invalid &&
      name === 'submit_result' &&
      calls.length === 1 &&
      value &&
      isDeepStrictEqual(input, {
        result: suffix === undefined ? value : `${value}:${suffix}`,
      })
    ) {
      calls.push([name, input])
      return { ok: true, message: 'Received' } as const
    }
    invalid = true
    return {
      ok: false,
      fault: 'arguments',
      message: 'Unexpected qualification call',
    } as const
  })
  return {
    call,
    started,
    release,
    calls,
    refused,
    get value() {
      return value
    },
    get invalid() {
      return invalid || checking
    },
  }
})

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
