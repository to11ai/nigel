import { Context, Effect, type Scope } from 'effect'
import type { EngineTools } from '../harness/types.ts'
import { canonical } from '../store/canonical.ts'
import { sha256 } from '../store/hash.ts'
import { type Masker, toolDefinitions } from './step.ts'

export class ToolServer extends Context.Service<
  ToolServer,
  {
    open(
      call: EngineTools['call'],
    ): Effect.Effect<EngineTools, never, Scope.Scope>
  }
>()('@nigel/engine/runner/ToolServer') {
  static readonly inProcess = (tools: EngineTools['tools']) =>
    ToolServer.of({
      open: (call) =>
        Effect.succeed({
          address: '',
          token: '',
          tools,
          call,
          connected: Effect.void,
        }),
    })
}

export const listedTools = Effect.fnUntraced(function* (
  masker: Masker,
  handle: EngineTools,
) {
  const tools = []
  for (const { name, description, inputSchema } of handle.tools) {
    const digest = sha256(yield* canonical({ name, description, inputSchema }))
    tools.push({ name, digest })
  }
  return toolDefinitions(masker, tools)
})
