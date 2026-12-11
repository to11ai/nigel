// The artifacts of a stage, attached by the engine once its result is kept
// (see The process in docs/design/tasks-and-process.md).

import { Effect, Result } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import {
  type ExpressionVariables,
  evaluateText,
} from '../definition/expression.ts'
import type { ReportedFiles } from '../runs/end.ts'
import { defaults } from '../store/defaults.ts'
import type { Trust } from '../store/event.ts'
import { linkPattern, type PayloadOf } from '../store/event-types.ts'
import type { TaskContext } from '../store/with-task.ts'
import { removedRead } from './conditions.ts'
import { engine } from './enter.ts'
import { checkFiles } from './file-limits.ts'

type Evaluated =
  | Exclude<PayloadOf<'artifact.added'>, { document: unknown }>
  | { title: string; document: string }

type FileFault = NonNullable<
  PayloadOf<'task.needs_decision'>['files']
>[number]['fault']

/**
 * Evaluates the artifacts that a stage declares and appends one
 * `artifact.added` for each, a document stored once. It appends nothing and
 * returns the fault when a file cannot be kept or an expression fails.
 */
export const attachArtifacts = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: GraphStage,
  variables: ExpressionVariables,
  trust: Trust,
  removed: ReadonlyArray<string>,
  files: ReportedFiles | undefined,
) {
  const declared = stage.stage
  if (declared.kind !== 'agent' && declared.kind !== 'run') return
  const artifacts = declared.artifacts ?? []
  // Check all paths in declaration order before an expression can fail.
  const reports = artifacts.flatMap((item) =>
    item?.kind === 'file' && item.file !== undefined
      ? [
          files?.get(item.file) ?? {
            path: item.file,
            fault: 'unreported' as const,
          },
        ]
      : [],
  )
  const checked = yield* checkFiles(
    context,
    reports.filter((file) => 'digest' in file),
  )
  const faults = new Map<FileFault, string[]>()
  for (const file of reports) {
    const fault = 'fault' in file ? file.fault : checked.faults.get(file.path)
    if (fault === undefined) continue
    const paths = faults.get(fault) ?? []
    paths.push(file.path)
    faults.set(fault, paths)
  }
  if (faults.size > 0) {
    return { files: Array.from(faults, ([fault, paths]) => ({ fault, paths })) }
  }
  // Every artifact is evaluated before the first is appended, so a fault
  // leaves none of them in the thread.
  const evaluated: Evaluated[] = []
  for (const artifact of artifacts) {
    if (artifact === undefined) continue
    const { title } = artifact
    const titled = title === undefined ? {} : { title }
    if (artifact.kind === 'file' && artifact.file !== undefined) {
      const file = files?.get(artifact.file)
      if (file !== undefined && 'digest' in file) {
        const replaces = checked.replaces.get(file.path)
        evaluated.push({
          ...titled,
          ...file,
          stage: stage.name,
          ...(replaces === undefined ? {} : { replaces }),
        })
      }
      continue
    }
    if (artifact.kind === 'url' && artifact.url !== undefined) {
      if (removedRead(artifact.url, removed) !== undefined)
        return 'expression_error' as const
      const url = yield* Effect.result(evaluateText(artifact.url, variables))
      if (Result.isFailure(url) || !linkPattern.test(url.success)) {
        return 'expression_error' as const
      }
      evaluated.push({ ...titled, url: url.success })
    } else if (
      artifact.kind === 'document' &&
      artifact.document !== undefined
    ) {
      if (removedRead(artifact.document, removed) !== undefined)
        return 'expression_error' as const
      // A document can be as long as one result.
      const document = yield* Effect.result(
        evaluateText(artifact.document, variables, defaults.run.resultBytes),
      )
      if (Result.isFailure(document)) return 'expression_error' as const
      evaluated.push({ title: title ?? '', document: document.success })
    }
  }
  for (const artifact of evaluated) {
    const payload =
      'document' in artifact
        ? {
            title: artifact.title,
            document: yield* context.store(artifact.document),
          }
        : artifact
    yield* context.append({
      type: 'artifact.added',
      payload,
      actor: engine,
      trust,
    })
  }
  return undefined
})
