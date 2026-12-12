import type { ReadDefinition } from '../parse.ts'
import type { Problem } from '../problem.ts'
import { quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { type GraphStage, processGraph } from './graph.ts'
import { expressionNames, keyVariables, type NamedExpression } from './names.ts'
import { subjectOf } from './subject.ts'

// A read of a result fits the graph. An expression or a subject that reads
// the result of a stage which may not have run, because the reading stage
// does not need it or because it can be skipped, is reported, so that no
// task stops on a result that is not there.

const file = 'project.yaml'

// The stage whose `when` can skip `stage` while `reader` runs: the stage
// itself, or a loop around it that does not hold the reader and is not the
// reader. Nothing when none can. `unknown` when a `when` that decides it
// was not read.
function skippedBy(
  read: ReadDefinition,
  stage: GraphStage,
  reader: GraphStage,
): GraphStage | 'unknown' | undefined {
  let unknown = false
  for (const each of [stage, ...stage.loops]) {
    if (each !== stage && (each === reader || reader.loops.includes(each))) {
      continue
    }
    if (typeof each.stage.when === 'string') return each
    if (read.notRead(file, `${each.path}/when`)) unknown = true
  }
  return unknown ? 'unknown' : undefined
}

export const reads: CrossCheck = ({ read }) => {
  const graph = processGraph(read)
  const { expressions } = expressionNames(read)
  const problems: Array<Problem> = []

  // The stages whose result an expression reads, each once, and the stages
  // that it guards with `has(task.results.<stage>)`.
  const readIn = (expression: NamedExpression) => {
    const read = new Set<GraphStage>()
    const guarded = new Set<GraphStage>()
    for (const {
      stage,
      through,
      steps,
      field,
      guarded: inHas,
    } of expression.reads) {
      if (stage === undefined || through !== 'task.results') continue
      if (inHas && field.length === 0) guarded.add(stage)
      else if (!steps[1]?.optional) read.add(stage)
    }
    return { read, guarded }
  }

  for (const expression of expressions) {
    const { reader, path } = expression
    if (reader === undefined) continue
    const { read: stages, guarded } = readIn(expression)
    for (const stage of stages) {
      if (guarded.has(stage) || stage.stage.kind === 'loop') continue
      // A key that reads `result` runs after its own stage, whose result
      // is then there.
      if (stage === reader && keyVariables[expression.key].includes('result'))
        continue
      if (graph.needsForRead(reader, stage) === false) {
        problems.push({
          level: 'warning',
          code: 'result_not_needed',
          file,
          path,
          message: `${quoted(reader.name)} does not need ${quoted(stage.name)}, so the result of ${quoted(stage.name)} may not be there when this expression is read`,
          hint: `Guard the read with has(task.results.${stage.name}) or task.results.?${stage.name}, or let ${quoted(reader.name)} follow from ${quoted(stage.name)}.`,
        })
      }
      const by = skippedBy(read, stage, reader)
      if (by !== undefined && by !== 'unknown') {
        problems.push({
          level: 'error',
          code: 'skippable_result',
          file,
          path,
          message: `${quoted(stage.name)} can be skipped by ${whenOf(stage, by)}, so its result may not be there when this expression is read`,
          hint: `Guard the read with has(task.results.${stage.name}) or task.results.?${stage.name}.`,
        })
      }
    }
  }

  // The `when` of each stage that parsed, by the path of the stage.
  const whens = new Map(
    expressions.flatMap((expression) =>
      expression.key === 'when' ? [[expression.stage.path, expression]] : [],
    ),
  )
  // A subject is a read of the approval, which cannot hold `has()`: the
  // own `when` of the approval guards it.
  for (const approval of graph.stages) {
    const subject = subjectOf(read, approval)
    if (subject === undefined || subject.stage.stage.kind === 'loop') continue
    const { stage, at, named } = subject
    if (named && graph.needsForRead(approval, stage) === false) {
      problems.push({
        level: 'error',
        code: 'subject_not_needed',
        file,
        path: at,
        message: `the subject names the result of ${quoted(stage.name)}, and ${quoted(approval.name)} does not need ${quoted(stage.name)}`,
        hint: `Name the result of a stage that ${quoted(approval.name)} needs, or let it follow from ${quoted(stage.name)}.`,
      })
    }
    const by = skippedBy(read, stage, approval)
    if (by === undefined || by === 'unknown') continue
    if (typeof approval.stage.when === 'string') {
      const when = whens.get(approval.path)
      // A `when` that does not parse has its error, and nothing is known.
      if (when === undefined || readIn(when).guarded.has(stage)) continue
    } else if (read.notRead(file, `${approval.path}/when`)) continue
    problems.push({
      level: 'error',
      code: 'skippable_result',
      file,
      path: at,
      message: `the subject of ${quoted(approval.name)} is the result of ${quoted(stage.name)}, which can be skipped by ${whenOf(stage, by)}`,
      hint: `Give ${quoted(approval.name)} a when that holds has(task.results.${stage.name}).`,
    })
  }
  return problems
}

// The words for the `when` that can skip a stage.
function whenOf(stage: GraphStage, by: GraphStage): string {
  return by === stage
    ? 'its "when"'
    : `the "when" of the loop ${quoted(by.name)}`
}
