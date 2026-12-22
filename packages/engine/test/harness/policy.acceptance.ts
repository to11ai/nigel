import { createServer } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Sink } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import { inProcess } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { claimRun } from '../../src/runs/claim.ts'
import type { Sandbox } from '../../src/sandbox/types.ts'
import { eventsOf, newTask } from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'
import { checkPolicy } from './claude-policy.ts'
import { freshSandbox, listen } from './loopback.ts'

for (const [name, request, expected] of [
  ['unqualified empty', {}, []],
  ['empty', {}, []],
  ['reader', { files: 'read' }, ['Read', 'Glob', 'Grep']],
  ['ignored reader', { files: 'read' }, ['Read', 'Glob', 'Grep']],
] as const) {
  it.live(`the runner sends nothing without confirmation: ${name}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        let inference = 0
        const url = yield* listen(
          createServer((request, response) => {
            if (request.url?.split('?')[0] === '/v1/messages') inference++
            request.resume()
            response.writeHead(404).end()
          }),
        )
        const { files, deployment, proof } = checkPolicy(request)
        const qualified = name !== 'unqualified empty'
        const { project, version } = yield* applyFiles(
          files,
          qualified ? deployment : undefined,
        )
        const { id } = yield* createTask(newTask(project))
        const workingTools = [
          { ...proof, project, version, agent: 'planner', runner: 'runner-1' },
        ]
        const context =
          yield* Effect.context<Effect.Services<ReturnType<typeof claimRun>>>()
        const api = yield* inProcess
        const ended = yield* Deferred.make<void>()
        const adapter = yield* claudeCodeAdapter(startAcpSession)
        const server = yield* ToolServer.http
        let calls = 0
        const menus: string[][] = []
        let prompts = 0
        const create = Effect.fnUntraced(function* () {
          const box = yield* freshSandbox
          const spawn: Sandbox['spawn'] = (command, options) =>
            Effect.map(box.spawn(command, options), (peer) => ({
              ...peer,
              stdin: Sink.mapInput(peer.stdin, (bytes: Uint8Array) => {
                const frame = JSON.parse(Buffer.from(bytes).toString())
                if (frame.method === 'session/prompt') prompts++
                if (frame.method !== 'session/new') return bytes
                const settings = frame.params._meta.claudeCode.options
                menus.push(settings.tools)
                if (name !== 'ignored reader') return bytes
                settings.tools = ['Bash']
                return Buffer.from(`${JSON.stringify(frame)}\n`)
              }),
            }))
          return { ...box, spawn }
        })
        const { stop } = yield* runWithFakes([], {
          adapter: () => ({
            ...adapter,
            start: (spec) =>
              adapter.start({
                ...spec,
                env: {
                  ...spec.env,
                  ANTHROPIC_API_KEY: 'dummy',
                  ANTHROPIC_BASE_URL: url,
                },
              }),
          }),
          provider: (fake) => ({ ...fake, name: 'local', create }),
          server: {
            open: (call) =>
              server.open((name, input) => {
                calls++
                return call(name, input)
              }),
          },
          overrides: {
            claim: (input) =>
              Effect.provideContext(
                claimRun(input, qualified ? { workingTools } : {}),
                context,
              ),
            end: (input) =>
              Effect.tap(api.end(input), () =>
                Deferred.succeed(ended, undefined),
              ),
          },
        })
        yield* Deferred.await(ended)
        yield* stop
        assert.deepStrictEqual(menus, [[...expected]])
        assert.strictEqual(prompts, 0)
        assert.strictEqual(inference, 0)
        assert.strictEqual(calls, 0)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events.find((e) => e.type === 'harness.notice')?.payload,
          { text: 'The session did not confirm the selected working tools.' },
        )
        assert.isFalse(
          events.some((e) => e.type === 'run.tools' || e.type === 'tool.call'),
        )
      }),
    ),
  )
}
