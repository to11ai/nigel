import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { openAcpStdio } from '../../src/harness/acp-stdio.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

const sandbox = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  )
  const provider = yield* localSandboxProvider({ root })
  return yield* provider.create({ id: 'acp' })
})

const installation = {
  command: [process.execPath, join(import.meta.dirname, 'acp-peer.mjs')],
  executable: '/checked/claude',
}

it.live('closing with unread protocol output still ends the raw stream', () =>
  Effect.gen(function* () {
    const box = yield* sandbox
    const scope = yield* Scope.fork(yield* Effect.scope)
    const pipe = yield* Scope.provide(scope)(
      openAcpStdio(installation, { sandbox: box, env: { CASE: 'noise' } }),
    )
    yield* Stream.runDrain(Stream.take(pipe.raw, 1))
    yield* Scope.close(scope, Exit.void)
    yield* Stream.runDrain(pipe.raw)
  }),
)

it.live(
  'closing the session stops a peer holding session/new and ends both readers',
  () =>
    Effect.gen(function* () {
      const box = yield* sandbox
      const scope = yield* Scope.fork(yield* Effect.scope)
      const pipe = yield* Scope.provide(scope)(
        openAcpStdio(installation, {
          sandbox: box,
          env: { CASE: 'hold', CLAUDE_CODE_EXECUTABLE: '/wrong' },
        }),
      )
      const raw = yield* Effect.forkScoped(Stream.runCollect(pipe.raw))
      const writer = pipe.output.getWriter()
      const reader = pipe.input.getReader()
      const request = Effect.fnUntraced(function* (
        id: number,
        method: string,
        params: object,
      ) {
        const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
        yield* Effect.promise(() => writer.write(Buffer.from(`${line}\n`)))
        let reply = ''
        while (!reply.endsWith('\n')) {
          const chunk = yield* Effect.promise(() => reader.read())
          if (chunk.done) assert.fail('peer closed before answering')
          reply += Buffer.from(chunk.value).toString()
        }
        return reply
      })
      const hello = yield* request(1, 'initialize', {
        protocolVersion: 2,
        info: { name: 'nigel', version: '0.1' },
      })
      assert.strictEqual(JSON.parse(hello).result.protocolVersion, 2)
      const update = yield* request(2, 'session/new', { cwd: box.workspace })
      assert.strictEqual(JSON.parse(update).method, 'session/update')
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(join(box.workspace, 'pid'), 'utf8'),
        ),
      )
      const pending = reader.read()
      yield* Scope.close(scope, Exit.void)
      assert.isTrue((yield* Effect.promise(() => pending)).done)
      assert.strictEqual(
        Buffer.concat(yield* Fiber.join(raw)).toString(),
        hello + update,
      )
      assert.throws(() => process.kill(pid, 0), /ESRCH/)
    }),
)
