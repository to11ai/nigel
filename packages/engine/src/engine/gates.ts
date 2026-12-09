// The gates of a task (see The process and What an approval binds in
// docs/design/tasks-and-process.md). A gate opens when the walk enters it,
// and the task waits on a person.

import { DateTime, Effect } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import { quoted } from '../definition/words.ts'
import { canonical } from '../store/canonical.ts'
import { Database, type Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { newSalt } from '../store/hash.ts'
import { NotFoundError } from '../store/not-found.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { needDecision } from './decision.ts'
import { gateDigest } from './digest.ts'
import { engine } from './enter.ts'
import { TaskRefusedError } from './errors.ts'
import { graphOf } from './graph.ts'
import {
  byStage,
  gateKey,
  type ProcessState,
  undecidedResults,
} from './state.ts'

export type GateKind = PayloadOf<'gate.opened'>['kind']
export type GateRole = PayloadOf<'gate.opened'>['role']

/** Where the subject of an approval comes from. */
interface SubjectReference {
  readonly stage: string
  readonly field?: string
}

/** What a gate declares. */
interface DeclaredGate {
  readonly kind: GateKind
  readonly role: GateRole
  readonly timeoutMs: number
  /** Nothing for a signal gate, which has no subject. */
  readonly subject: SubjectReference | undefined
}

/**
 * What a stage declares as a gate, or nothing for a stage that is no gate.
 * The subject of an approval without `subject` is the result of the one
 * stage that it needs. A signal gate without `who` gets the role `owner`.
 * Why `owner`: an owner can answer by hand a gate that a connector would
 * answer, and the thread then says who was allowed.
 */
function declaredGate(stage: GraphStage): DeclaredGate | undefined {
  const declared = stage.stage
  if (declared.kind === 'approval') {
    const [need] = stage.needs ?? []
    const subject = declared.approval?.subject
    return {
      kind: 'approval',
      role: declared.approval?.who ?? 'approver',
      timeoutMs: declared.approval?.timeout ?? defaults.definition.gateTimeout,
      subject:
        subject?.stage !== undefined
          ? {
              stage: subject.stage,
              ...(subject.field === undefined ? {} : { field: subject.field }),
            }
          : need === undefined
            ? undefined
            : { stage: need.name },
    }
  }
  if (declared.kind === 'signal') {
    return {
      kind: 'signal',
      role: declared.signal?.who ?? 'owner',
      timeoutMs: declared.signal?.timeout ?? defaults.definition.gateTimeout,
      subject: undefined,
    }
  }
  return undefined
}

// The subject that a reference names in the results of the task.
function subjectOf(
  results: ProcessState['results'],
  reference: SubjectReference,
): unknown {
  const result = byStage(results, reference.stage)
  if (reference.field === undefined) return result
  return isObject(result) ? byStage(result, reference.field) : undefined
}

/**
 * Opens the gate that the task has just entered, in the change of the walk:
 * it stores the subject of an approval whole with its digest and the salt
 * that the digest covers, inserts the row of the gate in the state `open`
 * with its role and its deadline, writes the timer of the gate, due at the
 * deadline, sets the task to `waiting` and appends `gate.opened`. The salt is
 * new for each opening, and no event holds it. The deadline is the time of
 * the change plus the timeout of the gate. A gate opens also while an earlier
 * run of the task is not yet known to be over, because it starts no run.
 *
 * It opens nothing when the stage is no gate. When the subject of an
 * approval is missing, `null` or a result that a removal emptied and no
 * move has decided, the gate does not open either, and the task needs a
 * decision (`expression_error`) whose `subject` names the subject and which
 * of the three it is. Why no `condition.evaluated`: a subject is no
 * condition, and a message would be content in an event of structure.
 */
export const openGate = Effect.fnUntraced(function* (
  context: TaskContext,
  state: ProcessState,
  stage: GraphStage,
  entry: number,
) {
  const { tx, task, at } = context
  const gate = declaredGate(stage)
  if (gate === undefined) return
  let subject: NonNullable<unknown> | null = null
  // What `gate.opened` holds of the subject: its reference and its size.
  let reference: { subject: SubjectReference; size: number } | undefined
  if (gate.subject !== undefined) {
    const value = subjectOf(state.results, gate.subject)
    const removed = undecidedResults(state).includes(gate.subject.stage)
    if (removed || value === undefined || value === null) {
      const absent = removed ? 'removed' : value === null ? 'null' : 'missing'
      return yield* needDecision(context, 'expression_error', stage.name, {
        subject: { ...gate.subject, absent },
      })
    }
    subject = value
    reference = {
      subject: gate.subject,
      size: Buffer.byteLength(yield* canonical(value), 'utf8'),
    }
  }
  const salt = yield* newSalt
  const digest = yield* gateDigest({
    task: task.id,
    gate: stage.name,
    entry,
    subject,
    salt,
  })
  const deadline = DateTime.add(at, { milliseconds: gate.timeoutMs })
  yield* tx.query(
    `insert into gates
       (task, gate, entry, kind, state, role, subject, subject_stage,
        subject_field, subject_size, salt, digest, opened_at, deadline)
     values ($1, $2, $3, $4, 'open', $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      task.id,
      stage.name,
      entry,
      gate.kind,
      gate.role,
      subject === null ? null : JSON.stringify(subject),
      reference?.subject.stage ?? null,
      reference?.subject.field ?? null,
      reference?.size ?? null,
      salt,
      digest,
      DateTime.toDate(at),
      DateTime.toDate(deadline),
    ],
  )
  yield* tx.query(
    `insert into background (task, kind, key, at)
     values ($1, 'expire', $2, $3)`,
    [task.id, gateKey(stage.name, entry), DateTime.toDate(deadline)],
  )
  yield* context.save({ state: 'waiting' })
  yield* context.append({
    type: 'gate.opened',
    payload: {
      gate: stage.name,
      entry,
      kind: gate.kind,
      role: gate.role,
      deadline: DateTime.formatIso(deadline),
      digest,
      ...reference,
    },
    actor: engine,
  })
})

/** Whether a gate has a row for this entry, in any state. */
export const hasOpened = (
  tx: Statements,
  task: string,
  gate: string,
  entry: number,
) =>
  Effect.map(
    tx.query(
      'select 1 from gates where task = $1 and gate = $2 and entry = $3',
      [task, gate, entry],
    ),
    (rows) => rows.length > 0,
  )

/** The open gate of a name at the entry at which the task stands. */
export interface OpenGate {
  readonly kind: GateKind
  readonly gate: string
  readonly entry: number
  readonly description?: string
  readonly role: GateRole
  readonly deadline: DateTime.Utc
  /** The subject of an approval, and `null` for a signal gate. */
  readonly subject: unknown
  /** The bytes of the canonical form of the subject; none at a signal gate. */
  readonly size?: number
  /**
   * The salt that the digest covers. With the task, the gate, the entry and
   * the subject it gives the digest again. A gate that opened before gates
   * had a salt has none, and neither has a gate whose subject a removal
   * emptied.
   */
  readonly salt?: string
  readonly digest: string
}

/** An answer that the engine did not take, with its reason. */
export interface GateRefusal {
  readonly refused: 'not_open'
}

/** A read of the gate of a task, by the name of the gate. */
export interface GateRead {
  readonly task: string
  readonly gate: string
}

/**
 * Reads the open gate of a name at the entry at which the task stands, and
 * changes nothing. A gate at which the task does not wait, or without an
 * open row at that entry, answers `not_open`. A name that is no gate of the
 * process of the task is refused as an input, and a task that is not there
 * is a `NotFoundError`.
 */
export const readGate = (input: GateRead) =>
  Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const [task] = yield* tx.query(
          'select project, definition_version, state, stage, visits from tasks where id = $1',
          [input.task],
        )
        if (task === undefined) {
          return yield* new NotFoundError({
            what: 'task',
            id: input.task,
            message: `no task has the id ${input.task}`,
          })
        }
        const graph = graphOf(
          yield* loadDefinition(
            tx,
            String(task.project),
            Number(task.definition_version),
          ),
        )
        const stage = graph.stage(input.gate)
        const gate = stage === undefined ? undefined : declaredGate(stage)
        if (stage === undefined || gate === undefined) {
          return yield* new TaskRefusedError({
            input: 'gate',
            message: `${quoted(input.gate)} is no gate of the process of the task ${input.task}`,
          })
        }
        const visits = task.visits as Readonly<Record<string, number>>
        const notOpen: GateRefusal = { refused: 'not_open' }
        const entry = byStage(visits, stage.name)
        if (
          task.state !== 'waiting' ||
          task.stage !== stage.name ||
          entry === undefined
        ) {
          return notOpen
        }
        const [row] = yield* tx.query(
          `select role, subject, subject_size, salt, digest, deadline
             from gates
            where task = $1 and gate = $2 and entry = $3 and state = 'open'`,
          [input.task, stage.name, entry],
        )
        if (row === undefined) return notOpen
        const description = stage.stage.description
        return {
          kind: gate.kind,
          gate: stage.name,
          entry,
          ...(description === undefined ? {} : { description }),
          role: row.role as GateRole,
          deadline: DateTime.makeUnsafe(row.deadline as Date),
          subject: row.subject as unknown,
          ...(row.subject_size === null
            ? {}
            : { size: Number(row.subject_size) }),
          ...(row.salt === null ? {} : { salt: String(row.salt) }),
          digest: String(row.digest),
        } satisfies OpenGate
      }),
    )
  })
