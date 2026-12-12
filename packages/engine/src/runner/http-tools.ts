import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { createMcpHandler, Server } from '@modelcontextprotocol/server'
import { Deferred, Effect, FiberSet, Schema } from 'effect'
import { Hono } from 'hono'
import type { EngineTools } from '../harness/types.ts'
import { catalogue } from './catalogue.ts'

export class ToolListenerError extends Schema.TaggedError<ToolListenerError>()(
  'ToolListenerError',
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export const listenForTools = Effect.gen(function* () {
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
  const listener = createServer(getRequestListener(app.fetch))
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
  return Effect.fnUntraced(function* (call: EngineTools['call']) {
    const run = yield* FiberSet.makeRuntimePromise()
    const token = randomBytes(32).toString('hex')
    const tools = catalogue()
    const ready = yield* Deferred.make<void>()
    const serve = async (request: Request, { outgoing }: HttpBindings) => {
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
              // Why: the SDK sends a rejected handler's message, code and data to the client.
              throw new Error('Internal error', { cause })
            }
          })
          return server
        },
        { maxSubscriptions: 0 },
      )
      outgoing.once('close', () => void mcp.close())
      return mcp.fetch(request)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => attempts.set(token, serve)),
      () => Effect.sync(() => attempts.delete(token)),
    )
    return { address, token, tools, call, connected: Deferred.await(ready) }
  })
})
