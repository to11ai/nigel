import type { ReadDefinition } from '../parse.ts'
import { oncePerDefinition } from './check.ts'
import { type GraphStage, processGraph } from './graph.ts'

// The subject of an approval: the result that a person is asked about. The
// checks of names, of reads and of who decides, and the check of the shape,
// read it here, so that they agree on which stage it is.

const file = 'project.yaml'

// The subject as the approval writes it.
export interface WrittenSubject {
  // The name of the stage that `subject` names.
  readonly name: string
  // The field of its result that `subject` names. Nothing for the whole
  // result.
  readonly field: string | undefined
  // The place of `subject`: `<approval>/approval/subject`.
  readonly at: string
}

// The subject stage of an approval.
export interface Subject {
  // The stage whose result the approval asks about. It may be a loop,
  // which has no result of its own.
  readonly stage: GraphStage
  // The field of that result that `subject` names. Nothing for the whole
  // result.
  readonly field: string | undefined
  // The place of the subject: `<approval>/approval/subject`, or the one
  // need of the approval when it has no `subject`.
  readonly at: string
  // True when `subject` names it, false when it is the one stage that the
  // approval needs.
  readonly named: boolean
}

// The `subject` that an approval writes. Nothing when the stage is no
// approval, or has no `subject` that was read.
export function writtenSubject(
  approval: GraphStage,
): WrittenSubject | undefined {
  const { stage, path } = approval
  if (stage.kind !== 'approval') return undefined
  const subject = stage.approval?.subject
  if (typeof subject?.stage !== 'string') return undefined
  return {
    name: subject.stage,
    field: typeof subject.field === 'string' ? subject.field : undefined,
    at: `${path}/approval/subject`,
  }
}

// The subject stage of every stage of the process, made once for each read
// definition.
const subjects = oncePerDefinition(
  (read) =>
    new Map(
      processGraph(read).stages.map((stage) => [stage, find(read, stage)]),
    ),
)

// The subject stage of an approval: the stage that its `subject` names, or
// else the one stage of its own level that it needs. Nothing when the stage
// is no approval, when its `subject` or its `needs` was not read, when no
// stage has the name, or when it needs no single stage of its own level.
export function subjectOf(
  read: ReadDefinition,
  approval: GraphStage,
): Subject | undefined {
  return subjects(read).get(approval)
}

function find(read: ReadDefinition, approval: GraphStage): Subject | undefined {
  const { stage, path, needs, level } = approval
  if (stage.kind !== 'approval') return undefined
  if (read.notRead(file, `${path}/approval/subject`)) return undefined
  const written = writtenSubject(approval)
  if (written !== undefined) {
    const named = processGraph(read).stage(written.name)
    if (named === undefined) return undefined
    return { stage: named, field: written.field, at: written.at, named: true }
  }
  if (
    stage.approval?.subject !== undefined ||
    stage.approval?.files !== undefined ||
    read.notRead(file, `${path}/approval/files`)
  )
    return undefined
  const [need, ...more] = needs ?? []
  if (need?.stage === undefined || more.length > 0) return undefined
  if (need.stage.level !== level) return undefined
  return { stage: need.stage, field: undefined, at: need.path, named: false }
}
