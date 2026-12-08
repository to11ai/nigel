// The artifacts of a stage, attached by the engine once its result is kept
// (see Results and artifacts in the spec of #5 and The process in
// docs/design/tasks-and-process.md).

import { Effect, Result } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import {
  type ExpressionVariables,
  evaluateText,
} from '../definition/expression.ts'
import { defaults } from '../store/defaults.ts'
import type { Trust } from '../store/event.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { engine } from './enter.ts'

// A link that a board can show: an http or https address without white
// space, as the schema of `artifact.added` asks.
const link = /^https?:\/\/\S+$/u

/**
 * Evaluates the artifacts that a stage declares and appends one
 * `artifact.added` for each, a document stored once. It appends nothing and
 * gives false when one cannot be evaluated or its link is no http or https
 * address: the task then needs a decision.
 */
export const attachArtifacts = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: GraphStage,
  variables: ExpressionVariables,
  trust: Trust,
) {
  const declared: Readonly<Record<string, unknown>> = stage.stage
  const artifacts = Array.isArray(declared.artifacts) ? declared.artifacts : []
  // Every artifact is evaluated before the first is appended, so a fault
  // leaves none of them in the thread.
  const evaluated: Array<{ title?: string; url?: string; document?: string }> =
    []
  for (const artifact of artifacts) {
    if (!isObject(artifact)) continue
    const title =
      typeof artifact.title === 'string' ? artifact.title : undefined
    if (typeof artifact.url === 'string') {
      const url = yield* Effect.result(evaluateText(artifact.url, variables))
      if (Result.isFailure(url) || !link.test(url.success)) return false
      evaluated.push({
        ...(title === undefined ? {} : { title }),
        url: url.success,
      })
    } else if (typeof artifact.document === 'string') {
      // A document can be as long as one result.
      const document = yield* Effect.result(
        evaluateText(artifact.document, variables, defaults.run.resultBytes),
      )
      if (Result.isFailure(document)) return false
      evaluated.push({ title: title ?? '', document: document.success })
    }
  }
  for (const { title, url, document } of evaluated) {
    if (url !== undefined) {
      yield* context.append({
        type: 'artifact.added',
        payload: { ...(title === undefined ? {} : { title }), url },
        actor: engine,
        trust,
      })
    } else if (document !== undefined) {
      yield* context.append({
        type: 'artifact.added',
        payload: {
          title: title ?? '',
          document: yield* context.store(document),
        },
        actor: engine,
        trust,
      })
    }
  }
  return true
})
