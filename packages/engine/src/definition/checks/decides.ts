import { reachOf } from '../expression.ts'
import type { Problem } from '../problem.ts'
import { quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { type GraphStage, processGraph } from './graph.ts'
import {
  expressionNames,
  type NamedExpression,
  type NamedRead,
} from './names.ts'
import { subjectOf } from './subject.ts'

// Who decides at an approval, and what the deciding agent can read.

const file = 'project.yaml'

// The name of the field that a read takes from the result of `stage`, or
// nothing when it reads no field of it. `has(task.results.<stage>)` reads
// no field: it asks whether the stage ran.
function fieldOf(read: NamedRead, stage: GraphStage): string | undefined {
  if (read.stage !== stage) return undefined
  const [first] = read.field
  return first?.kind === 'field' ? first.name : undefined
}

// Whether a read takes what the result of `stage` reports: a field of it,
// or the whole result, which holds every field. `has(task.results.<stage>)`
// is no such read.
function readsResult(read: NamedRead, stage: GraphStage): boolean {
  if (read.stage !== stage) return false
  return fieldOf(read, stage) !== undefined || wholeResult(read)
}

// A read of a whole result outside `has()`, such as
// `size(task.results.plan)`.
function wholeResult(read: NamedRead): boolean {
  return read.stage !== undefined && read.field.length === 0 && !read.guarded
}

// The approval whose decision a read takes: `task.results.<gate>.approved`
// or `.rejected`, or `result.approved` or `result.rejected` in `passes` or
// `stops` of the gate itself.
function decisionOf(
  expression: NamedExpression,
  read: NamedRead,
): GraphStage | undefined {
  const gate = read.stage
  if (gate?.stage.kind !== 'approval') return undefined
  if (
    read.variable === 'result' &&
    expression.key !== 'passes' &&
    expression.key !== 'stops'
  ) {
    return undefined
  }
  const field = fieldOf(read, gate)
  return field === 'approved' || field === 'rejected' ? gate : undefined
}

export const decides: CrossCheck = ({ read }) => {
  const { expressions } = expressionNames(read)
  const problems: Array<Problem> = []
  const stages = processGraph(read).stages
  const gates = new Set(
    stages.flatMap((stage) =>
      stage.stage.kind === 'approval' ? [stage, ...stage.loops] : [],
    ),
  )
  const deciding = new Set<GraphStage>()
  let allResults = false

  for (const expression of expressions) {
    // An expression with a name that got an error says nothing more.
    if (!expression.named) continue
    const { reader, reads, key, path } = expression

    if (key === 'when' && reader && gates.has(reader)) {
      for (const each of reads) {
        if (reachOf(each)?.results === 'all') allResults = true
        if (each.stage && readsResult(each, each.stage))
          deciding.add(each.stage)
      }
    }

    // `own_report`: the `when` of an approval about the result of an agent
    // stage reads a field of that result, or all of it, and nothing else. The `when` of a
    // loop is not covered.
    if (key === 'when' && reader?.stage.kind === 'approval') {
      const subject = subjectOf(read, reader)
      if (
        subject?.stage.stage.kind === 'agent' &&
        reads.every((each) => each.stage === subject.stage) &&
        reads.some((each) => readsResult(each, subject.stage))
      ) {
        problems.push({
          level: 'warning',
          code: 'own_report',
          file,
          path,
          message:
            'a person is asked only on the word of the agent that is judged',
          hint: 'Let a fact from an action stage decide, or give the gate no condition.',
        })
      }
    }

    // `unseen_field`: the decision of an approval, read together with a
    // field of its subject stage that the subject does not hold, or with the
    // whole result, which holds more than the subject.
    for (const decision of reads) {
      const gate = decisionOf(expression, decision)
      if (gate === undefined) continue
      const subject = subjectOf(read, gate)
      // A subject that is a whole result holds every field.
      if (subject?.field === undefined) continue
      const shown = `task.results.${subject.stage.name}.${subject.field}`
      for (const each of reads) {
        const field = fieldOf(each, subject.stage)
        const whole = each.stage === subject.stage && wholeResult(each)
        if (!whole && (field === undefined || field === subject.field)) {
          continue
        }
        const unseen = whole
          ? `task.results.${subject.stage.name}`
          : `task.results.${subject.stage.name}.${field}`
        problems.push({
          level: 'warning',
          code: 'unseen_field',
          file,
          path,
          message: whole
            ? `the decision of ${quoted(gate.name)} is read together with all of ${unseen}, and its subject ${shown} holds only part of it: the person never saw the rest`
            : `the decision of ${quoted(gate.name)} is read together with ${unseen}, and its subject ${shown} does not hold that field: the person never saw it`,
          hint: `Widen the subject to task.results.${subject.stage.name}, or decide on a fact that an action stage worked out.`,
        })
      }
    }
  }
  for (const producer of stages) {
    const { stage, path, name } = producer
    if (
      stage.kind === 'agent' &&
      stage.reads === undefined &&
      !read.notRead(file, `${path}/reads`) &&
      (allResults || deciding.has(producer))
    ) {
      problems.push({
        level: 'warning',
        code: 'implicit_reads',
        file,
        path: `${path}/agent`,
        message: `the result of ${quoted(name)} can decide whether a person is asked`,
        hint: 'Declare the producers this agent may read with "reads", or use reads: [] for no earlier entries.',
      })
    }
  }
  return problems
}
