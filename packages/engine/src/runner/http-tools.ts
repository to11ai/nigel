import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { createMcpHandler, Server } from '@modelcontextprotocol/server'
import { Deferred, Effect, FiberSet, Schema } from 'effect'
import { Hono } from 'hono'
import type { EngineTools } from '../harness/types.ts'
import { defaults } from '../store/defaults.ts'
import { catalogue } from './catalogue.ts'

export class ToolListenerError extends Schema.TaggedError<ToolListenerError>()(
  'ToolListenerError',
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export const listenForTools = Effect.fnUntraced(function* (limit?: number) {
  const { app, open } = toolRoutes(limit)
  const serve = getRequestListener(app.fetch)
  const listener = createServer((request, response) => {
    const host = `127.0.0.1:${request.socket.localPort}`
    const origin = request.headers.origin
    if (
      request.headers.host !== host ||
      (origin !== undefined && origin !== `http://${host}`)
    ) {
      response.writeHead(403).end()
      return
    }
    return serve(request, response)
  })
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => once(listener.listen(0, '127.0.0.1'), 'listening'),
      catch: (cause) =>
        new ToolListenerError({
          message: String(cause),
          cause,
          code: (cause as NodeJS.ErrnoException).code,
        }),
    }),
    () =>
      Effect.promise(() => {
        const closed = once(listener, 'close')
        listener.close()
        listener.closeAllConnections()
        return closed
      }),
  )
  const bound = listener.address()
  if (!bound || typeof bound === 'string')
    return yield* Effect.die('Expected a TCP listener')
  const address = `http://127.0.0.1:${bound.port}/mcp`
  return (call: EngineTools['call']) => open(address, call)
})

export function toolRoutes(limit: number = defaults.mcp.outstanding) {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Expected a positive HTTP request limit')
  const attempts = new Map<
    string,
    (request: Request, bindings: HttpBindings) => Promise<Response>
  >()
  const app = new Hono<{ Bindings: HttpBindings }>()
  app.all('/mcp', async (c) => {
    const token = /^Bearer +(.+)$/i.exec(
      c.req.header('Authorization') ?? '',
    )?.[1]
    const serve = token && attempts.get(token)
    if (!serve) return c.body(null, 401)
    if (c.req.method !== 'POST') return c.body(null, 405)
    return serve(c.req.raw, c.env)
  })
  const open = Effect.fnUntraced(function* (
    address: string,
    call: EngineTools['call'],
  ) {
    const run = yield* FiberSet.makeRuntimePromise()
    const runSync = Effect.runSyncWith(yield* Effect.context<never>())
    const token = randomBytes(32).toString('hex')
    const tools = catalogue()
    const ready = yield* Deferred.make<void>()
    let outstanding = 0
    const serve = async (request: Request, { outgoing }: HttpBindings) => {
      if (outstanding >= limit) return new Response('busy', { status: 429 })
      outstanding++
      // Why: the reply stream can close while an accepted call still runs.
      let running = 0
      let closed = false
      const mcp = createMcpHandler(
        () => {
          const server = new Server(
            { name: 'nigel', version: '0.1' },
            { capabilities: { tools: {} } },
          )
          server.setRequestHandler('tools/list', () => {
            // Why: the SDK can start an event stream before it writes the result.
            outgoing.once('finish', () => {
              if (outgoing.statusCode === 200)
                Deferred.doneUnsafe(ready, Effect.void)
            })
            return { tools }
          })
          server.setRequestHandler('tools/call', async ({ params }) => {
            if (closed) throw new Error('Request closed')
            running++
            try {
              const reply = await run(
                Effect.catch(
                  call(params.name, params.arguments ?? {}),
                  (error) =>
                    Effect.succeed({
                      ok: false,
                      fault: 'lease_lost',
                      message: error.message,
                    }),
                ),
              )
              return {
                content: [{ type: 'text', text: JSON.stringify(reply) }],
                isError: !reply.ok,
              }
            } catch (cause) {
              runSync(Effect.logError('Engine tool call failed', cause))
              // Why: the SDK sends a rejected handler's message, code and data to the client.
              throw new Error('Internal error')
            } finally {
              if (--running === 0 && closed) outstanding--
            }
          })
          return server
        },
        { maxSubscriptions: 0, maxRequestBodySize: defaults.mcp.bodyBytes },
      )
      outgoing.once('close', () => {
        closed = true
        if (running === 0) outstanding--
        void mcp.close()
      })
      return mcp.fetch(request)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => attempts.set(token, serve)),
      () => Effect.sync(() => attempts.delete(token)),
    )
    return { address, token, tools, call, connected: Deferred.await(ready) }
  })
  return { app, open }
}
