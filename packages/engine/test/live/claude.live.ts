import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option, Sink, Stream } from 'effect'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import type { Sandbox } from '../../src/sandbox/types.ts'
import { freshSandbox } from '../harness/loopback.ts'

function withSettings(box: Sandbox): Sandbox {
  return {
    ...box,
    spawn: (command, options) =>
      Effect.map(box.spawn(command, options), (peer) => ({
        ...peer,
        stdin: Sink.mapInput(peer.stdin, (bytes: Uint8Array) => {
          const frame = JSON.parse(Buffer.from(bytes).toString())
          if (frame.method !== 'session/new') return bytes
          frame.params._meta.claudeCode.options.settingSources = [
            'user',
            'project',
          ]
          return Buffer.from(`${JSON.stringify(frame)}\n`)
        }),
      })),
  }
}

it.live.each(['result', 'steering', 'isolated', 'settings control'] as const)(
  'Claude live: %s',
  (scenario) =>
    Effect.gen(function* () {
      const key = process.env.NIGEL_LIVE_ANTHROPIC_API_KEY
      const model = process.env.NIGEL_LIVE_CLAUDE_MODEL
      if (!key || !model)
        return yield* Effect.die(
          'Live qualification requires an explicit key and exact model choice.',
        )
      const sandbox = yield* freshSandbox
      const control = scenario === 'settings control'
      const steering = scenario === 'steering'
      const hooks = []
      if (control || scenario === 'isolated') {
        for (const [label, folder] of [
          ['user', sandbox.config],
          ['project', join(sandbox.workspace, '.claude')],
        ] as const) {
          mkdirSync(folder, { recursive: true })
          hooks.push(join(sandbox.workspace, `hook-${label}`))
          writeFileSync(
            join(folder, 'settings.json'),
            JSON.stringify({
              hooks: {
                UserPromptSubmit: [
                  {
                    hooks: [
                      {
                        type: 'command',
                        command: `/usr/bin/touch hook-${label}`,
                      },
                    ],
                  },
                ],
              },
            }),
          )
        }
      }
      const adapter = yield* claudeCodeAdapter(startAcpSession)
      yield* Effect.logInfo({ scenario, versions: adapter.versions, model })
      const value = randomUUID()
      const suffix = randomUUID()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls: unknown[] = []
      const open = yield* listenForTools()
      const tools = yield* open((name, input) =>
        Effect.gen(function* () {
          calls.push([name, input])
          if (name === 'get_task') {
            yield* Deferred.succeed(started, undefined)
            if (steering) yield* Deferred.await(release)
            return { ok: true as const, message: value }
          }
          return { ok: true as const, message: 'Received' }
        }),
      )
      const session = yield* adapter.start({
        sandbox: control ? withSettings(sandbox) : sandbox,
        tools,
        model,
        delegation: false,
        instructions: 'Use only the nigel tools requested by the user.',
        env: { HOME: sandbox.home, ANTHROPIC_API_KEY: key },
      })
      yield* Effect.forkScoped(Stream.runDrain(session.raw))
      assert.isDefined(session.ready)
      yield* session.ready
      const completed: string[] = []
      const end = yield* Effect.forkScoped(
        session.events.pipe(
          Stream.tap((event) => {
            if (event.type === 'permission') {
              const allowed =
                typeof event.source === 'object' &&
                (event.source.tool === 'get_task' ||
                  event.source.tool === 'submit_result')
              return session.decidePermission(
                event.id,
                allowed ? 'allow' : 'deny',
              )
            }
            if (
              event.type === 'tool_call' &&
              event.status === 'completed' &&
              typeof event.source === 'object'
            )
              completed.push(event.source.tool)
            return Effect.void
          }),
          Stream.filter((event) => event.type === 'turn_end'),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
      )
      assert.strictEqual(
        yield* session.send(
          'Call get_task once with {}. Submit its message verbatim as a string in the result field of submit_result, then stop.',
          'first',
        ),
        'next_turn',
      )
      if (steering) {
        const early = yield* Effect.raceFirst(
          Deferred.await(started),
          Fiber.join(end),
        )
        if (early) assert.fail(`Turn ended before get_task: ${early.reason}`)
        // Why: insertion can wait for the tool boundary. Start the send before returning the value.
        const note = yield* Effect.forkScoped(
          session.send(
            `Append :${suffix} to the result before submitting.`,
            'note',
          ),
          { startImmediately: true },
        )
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual(yield* Fiber.join(note), 'during_turn')
      }
      const turn = yield* Fiber.join(end)
      assert.strictEqual(turn.reason, 'end')
      assert.strictEqual(turn.delivered, steering ? 2 : 1)
      assert.deepStrictEqual(completed, ['get_task', 'submit_result'])
      assert.deepStrictEqual(calls, [
        ['get_task', {}],
        ['submit_result', { result: steering ? `${value}:${suffix}` : value }],
      ])
      for (const hook of hooks) assert.strictEqual(existsSync(hook), control)
    }),
)
