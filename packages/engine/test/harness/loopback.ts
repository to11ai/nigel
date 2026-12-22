import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Deferred, Effect, Schema, Sink } from 'effect'
import { engineTools } from '../../src/engine/tools.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import type { Process } from '../../src/sandbox/types.ts'

class QualificationError extends Schema.TaggedError<QualificationError>()(
  'QualificationError',
  {
    outcome: Schema.Literals(['untested', 'unsupported']),
    code: Schema.optional(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const untested = (detail: string, cause?: NodeJS.ErrnoException) =>
  new QualificationError({
    outcome: 'untested',
    message: `untested: ${detail}`,
    code: cause?.code,
    cause,
  })

export const qualification = Effect.fnUntraced(function* (
  input: NodeJS.ProcessEnv,
) {
  const origin = input.ANTHROPIC_BASE_URL
  const model = input.NIGEL_LIVE_CLAUDE_MODEL
  const port =
    origin && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1]
  if (!origin || !port || Number(port) > 65535)
    return yield* untested(
      'expected a loopback gateway at http://127.0.0.1:<port>.',
    )
  if (
    !model?.trim() ||
    input.NIGEL_LIVE_ANTHROPIC_API_KEY !== 'dummy' ||
    input.ANTHROPIC_API_KEY ||
    input.ANTHROPIC_AUTH_TOKEN ||
    input.CLAUDE_CODE_OAUTH_TOKEN
  )
    return yield* untested(
      'qualification requires an explicit model picker and only the dummy credential.',
    )
  const trigger = input.NIGEL_LIVE_TRIGGER
  const limit = input.NIGEL_LIVE_LIMIT_MICROS_USD
  if (
    input.GITHUB_ACTIONS !== undefined ||
    input.GITHUB_EVENT_NAME !== undefined ||
    (trigger !== 'manual' && trigger !== 'scheduled') ||
    !limit ||
    !/^[1-9]\d*$/.test(limit) ||
    !Number.isSafeInteger(Number(limit))
  )
    return yield* untested(
      'expected a separate manual or scheduled run with a positive spending limit.',
    )
  return {
    trigger,
    limitMicrosUSD: Number(limit),
    model,
    env: { ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: 'dummy' },
  }
})

export const startQualification = Effect.fnUntraced(function* (
  input: NodeJS.ProcessEnv,
  scenario: 'result' | 'steering' | 'isolated' | 'settings control',
  create: typeof freshSandbox,
) {
  const { env, ...scope } = yield* qualification(input)
  const nonce = randomUUID()
  const refused = untested(
    'gateway did not confirm approval, credential and limit.',
  )
  // Why: a dedicated connection to the literal loopback address must not
  // follow redirects or use an ambient proxy.
  yield* Effect.callback<void, QualificationError>((resume) => {
    const check = request(
      `${env.ANTHROPIC_BASE_URL}/nigel/qualification`,
      {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json' },
      },
      (response) => {
        response.destroy()
        const { headers, statusCode } = response
        if (headers['nigel-nonce'] !== nonce) return resume(refused)
        if (statusCode === 422)
          return resume(
            new QualificationError({
              outcome: 'unsupported',
              message: 'unsupported: gateway rejected this combination.',
              cause: undefined,
            }),
          )
        if (
          statusCode === 204 &&
          headers['nigel-approved'] === scope.trigger &&
          headers['nigel-credential'] === 'ready' &&
          headers['nigel-limit-micros-usd'] === String(scope.limitMicrosUSD)
        )
          resume(Effect.void)
        else resume(refused)
      },
    )
    check.on(
      'error',
      (cause: NodeJS.ErrnoException & { rawPacket?: Buffer }) => {
        // Why: HTTP parser errors carry the gateway's unfiltered response bytes.
        delete cause.rawPacket
        resume(untested('gateway request failed.', cause))
      },
    )
    check.end(JSON.stringify({ ...scope, scenario, nonce }))
    return Effect.sync(() => {
      check.destroy()
    })
  }).pipe(
    /* external deadline: abort a stalled loopback gateway preflight */
    Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => refused }),
  )
  return { env, ...scope, sandbox: yield* create }
})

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
