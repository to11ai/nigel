import type { ReadDefinition } from '../parse.ts'
import type { Problem } from '../problem.ts'
import { quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { type GraphStage, processGraph } from './graph.ts'
import {
  expressionNames,
  type NamedExpression,
  type NamedRead,
} from './names.ts'

// Who decides at an approval: two warnings name an approval at which a
// person decides less than the definition seems to say.

const file = 'project.yaml'

// What an approval asks about: the subject stage, and the field of its
// result when the subject names one.
interface Asked {
  readonly stage: GraphStage
  readonly field: string | undefined
}

// The subject stage of an approval: the stage that its `subject` names, or
// else the one stage that it needs. Nothing when it is not known.
function askedAbout(
  read: ReadDefinition,
  approval: GraphStage,
): Asked | undefined {
  const graph = processGraph(read)
  const at = `${approval.path}/approval/subject`
  if (read.notRead(file, at)) return undefined
  const { stage } = approval
  if (stage.kind !== 'approval') return undefined
  const subject = stage.approval?.subject
  if (subject !== undefined) {
    if (typeof subject.stage !== 'string') return undefined
    const named = graph.stage(subject.stage)
    if (named === undefined) return undefined
    return {
      stage: named,
      field: typeof subject.field === 'string' ? subject.field : undefined,
    }
  }
  const [need, ...more] = approval.needs ?? []
  if (need?.stage === undefined || more.length > 0) return undefined
  return { stage: need.stage, field: undefined }
}

// The name of the field that a read takes from the result of `stage`, or
// nothing when it reads no field of it. `has(task.results.<stage>)` reads
// no field: it asks whether the stage ran.
function fieldOf(read: NamedRead, stage: GraphStage): string | undefined {
  if (read.stage !== stage) return undefined
  const [first] = read.field
  return first?.kind === 'field' ? first.name : undefined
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
  const asked = new Map<GraphStage, Asked | undefined>()
  const subjectOf = (approval: GraphStage) => {
    if (!asked.has(approval)) asked.set(approval, askedAbout(read, approval))
    return asked.get(approval)
  }

  for (const expression of expressions) {
    // An expression with a name that got an error says nothing more.
    if (!expression.named) continue
    const { reader, reads, key, path } = expression

    // `own_report`: the `when` of an approval about the result of an agent
    // stage reads a field of that result and nothing else. The `when` of a
    // loop is not covered.
    if (key === 'when' && reader?.stage.kind === 'approval') {
      const subject = subjectOf(reader)
      if (
        subject?.stage.stage.kind === 'agent' &&
        reads.every((each) => each.stage === subject.stage) &&
        reads.some((each) => fieldOf(each, subject.stage) !== undefined)
      ) {
        problems.push({
          level: 'warning',
          code: 'own_report',
          file,
          path,
          message:
            'a person is asked only on the word of the agent that is judged',
          hint: 'let a fact from an action stage decide, or give the gate no condition',
        })
      }
    }

    // `unseen_field`: the decision of an approval, read together with a
    // field of its subject stage that the subject does not hold.
    for (const decision of reads) {
      const gate = decisionOf(expression, decision)
      if (gate === undefined) continue
      const subject = subjectOf(gate)
      // A subject that is a whole result holds every field.
      if (subject?.field === undefined) continue
      const shown = `task.results.${subject.stage.name}.${subject.field}`
      for (const each of reads) {
        const field = fieldOf(each, subject.stage)
        if (field === undefined || field === subject.field) continue
        const unseen = `task.results.${subject.stage.name}.${field}`
        problems.push({
          level: 'warning',
          code: 'unseen_field',
          file,
          path,
          message: `the decision of ${quoted(gate.name)} is read together with ${unseen}, and its subject ${shown} does not hold that field: the person never saw it`,
          hint: `Widen the subject to task.results.${subject.stage.name}, or decide on a fact that an action stage worked out.`,
        })
      }
    }
  }
  return problems
}
