import { Context, Effect, Layer, type Scope } from 'effect'
import { type PromptText, textRenderer } from '../engine/prompt.ts'
import type { TaskView } from '../engine/tools.ts'
import type { EngineTools } from '../harness/types.ts'
import { canonical } from '../store/canonical.ts'
import { sha256 } from '../store/hash.ts'
import { catalogue } from './catalogue.ts'
import { listenForTools } from './http-tools.ts'
import { type Masker, toolDefinitions } from './step.ts'

export const markedTask = (task: TaskView): TaskView => {
  const show = textRenderer()
  const marked = (part: PromptText) => ({ ...part, text: show(part) })
  const { labels, thread } = task
  return {
    ...task,
    title: marked(task.title),
    body: marked(task.body),
    labels: {
      ...labels,
      values: labels.values.map((text) => show({ text, trust: labels.trust })),
    },
    // Why the whole JSON: a writer can choose property names too.
    results: Object.fromEntries(
      Object.entries(task.results).map(([stage, result]) => [
        stage,
        result.trust === 'person'
          ? result
          : {
              ...result,
              value: show({
                trust: result.trust,
                text: JSON.stringify(result.value),
              }),
            },
      ]),
    ),
    thread: {
      ...thread,
      notes: thread.notes.map(marked),
      questions: thread.questions.map(marked),
      followUps: thread.followUps.map(marked),
      files: thread.files.map((file) =>
        'path' in file
          ? { ...file, path: show({ trust: file.trust, text: file.path }) }
          : file,
      ),
      memories: thread.memories.map((memory) =>
        'key' in memory
          ? {
              ...memory,
              key: show({ trust: memory.trust, text: memory.key }),
              text: show(memory),
            }
          : memory,
      ),
    },
  }
}

export class ToolServer extends Context.Service<
  ToolServer,
  {
    open(
      call: EngineTools['call'],
    ): Effect.Effect<EngineTools, never, Scope.Scope>
  }
>()('@nigel/engine/runner/ToolServer') {
  static httpWithLimit(outstanding?: number) {
    return Effect.map(listenForTools(outstanding), (open) =>
      ToolServer.of({ open }),
    )
  }
  static readonly http = ToolServer.httpWithLimit()
  static readonly layer = Layer.effect(ToolServer, ToolServer.http)

  static readonly inProcess = ToolServer.of({
    open: (call) =>
      Effect.succeed({
        address: '',
        token: '',
        tools: catalogue(),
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
