// The gates of a task (see The process and What an approval binds in
// docs/design/tasks-and-process.md). A gate opens when the walk enters it,
// and the task waits on a person.

import { DateTime, Effect, Result, Schema } from 'effect'
import type { GraphStage, ProcessGraph } from '../definition/checks/graph.ts'
import type { ApprovalStage } from '../definition/stage.ts'
import { quoted } from '../definition/words.ts'
import { canonical } from '../store/canonical.ts'
import { Database, type Row, type Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import {
  type PayloadOf,
  refusedDigestCharacters,
} from '../store/event-types.ts'
import { newSalt } from '../store/hash.ts'
import { Name, Text } from '../store/input.ts'
import { NotFoundError } from '../store/not-found.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { needDecision } from './decision.ts'
import { gateDigest } from './digest.ts'
import { engine } from './enter.ts'
import { TaskRefusedError } from './errors.ts'
import { graphOf } from './graph.ts'
import { ownerInput } from './input.ts'
import { catalogueOf } from './prompt.ts'
import { selectInputs } from './spec.ts'
import {
  byStage,
  gateKey,
  gateResult,
  type ProcessState,
  readState,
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
  /** No result for a signal or a files-only approval. */
  readonly subject: SubjectReference | undefined
  readonly files?: ApprovalStage['approval']['files']
}

/**
 * What a stage declares as a gate, or nothing for a stage that is no gate.
 * The subject of an approval without `subject` or `files` is the result of the one
 * stage that it needs. A signal gate without `who` gets the role `owner`.
 * Why `owner`: an owner can answer by hand a gate that a connector would
 * answer, and the thread then says who was allowed.
 */
function declaredGate(stage: GraphStage): DeclaredGate | undefined {
  const declared = stage.stage
  if (declared.kind === 'approval') {
    const [need] = stage.needs ?? []
    const { subject, files } = (declared as ApprovalStage).approval
    return {
      kind: 'approval',
      role: declared.approval?.who ?? 'approver',
      timeoutMs: declared.approval?.timeout ?? defaults.definition.gateTimeout,
      files,
      subject:
        subject?.stage !== undefined
          ? {
              stage: subject.stage,
              ...(subject.field === undefined ? {} : { field: subject.field }),
            }
          : files !== undefined || need === undefined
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
  let cursors: string[] = []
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
  }
  if (gate.files !== undefined) {
    const catalogue = yield* catalogueOf(tx, task.id)
    const selected = yield* Effect.result(
      selectInputs(
        stage.name,
        gate.files,
        catalogue.map((file) => file.path),
      ),
    )
    if (Result.isFailure(selected) || selected.success.size === 0) {
      const first = gate.files[0]
      const missing = Result.isFailure(selected)
        ? selected.failure.missing
        : undefined
      const path = missing ?? (typeof first === 'string' ? first : first.path)
      return yield* needDecision(context, 'file_fault', stage.name, {
        files: [{ fault: 'missing', paths: [path] }],
      })
    }
    const files = catalogue.filter((file) => selected.success.has(file.path))
    cursors = files.map((file) => file.cursor)
    subject = subject === null ? { files } : { result: subject, files }
  }
  const size =
    subject === null
      ? null
      : Buffer.byteLength(yield* canonical(subject), 'utf8')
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
        subject_field, subject_size, salt, digest, opened_at, deadline, file_cursors)
     values ($1, $2, $3, $4, 'open', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      task.id,
      stage.name,
      entry,
      gate.kind,
      gate.role,
      subject === null ? null : JSON.stringify(subject),
      gate.subject?.stage ?? null,
      gate.subject?.field ?? null,
      size,
      salt,
      digest,
      DateTime.toDate(at),
      DateTime.toDate(deadline),
      cursors,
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
      ...(gate.subject && { subject: gate.subject }),
      ...(size !== null && { size }),
      ...(cursors.length > 0 && { files: cursors }),
    },
    actor: engine,
  })
})

/**
 * The row of a gate at an entry, as the walk reads it: nothing when the gate
 * has no row yet, and the result of the gate once a person answered it. The
 * result of an approval holds `approved` and `rejected`, and the result of a
 * signal gate holds `payload`. An open gate has no result.
 */
export const gateAnswer = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  gate: string,
  entry: number,
) {
  const [row] = yield* tx.query(
    'select state, payload from gates where task = $1 and gate = $2 and entry = $3',
    [task, gate, entry],
  )
  if (row === undefined) return undefined
  const state = String(row.state)
  return state === 'approved' || state === 'rejected' || state === 'received'
    ? { state, result: gateResult(state, row.payload) }
    : { state, result: undefined }
})

/**
 * The stage of a gate of the process by its name, and what it declares. A
 * name that is no gate, and with `kind` a gate of the other kind, are
 * refused as an input.
 */
export const gateStage = (
  graph: ProcessGraph,
  task: string,
  name: string,
  kind?: GateKind,
) => {
  const stage = graph.stage(name)
  const gate = stage === undefined ? undefined : declaredGate(stage)
  if (stage === undefined || gate === undefined) {
    return Effect.fail(
      new TaskRefusedError({
        input: 'gate',
        message: `${quoted(name)} is no gate of the process of the task ${task}`,
      }),
    )
  }
  if (kind !== undefined && gate.kind !== kind) {
    return Effect.fail(
      new TaskRefusedError({
        input: 'gate',
        message: `${quoted(name)} is a ${gate.kind} gate of the process of the task ${task}, and only an ${kind} takes this answer`,
      }),
    )
  }
  return Effect.succeed({ stage, gate })
}

/** Where a task stands, as the read of its open gate needs it. */
interface Standing {
  readonly state: string
  readonly stage: string | undefined
  readonly visits: Readonly<Record<string, number>>
}

/**
 * The open row of a gate at the entry at which the task stands, with that
 * entry. Nothing when the task does not wait at the gate, or when the row of
 * that entry is not open.
 */
export const openRow = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  standing: Standing,
  gate: string,
) {
  const entry = byStage(standing.visits, gate)
  if (
    standing.state !== 'waiting' ||
    standing.stage !== gate ||
    entry === undefined
  ) {
    return undefined
  }
  const [row] = yield* tx.query(
    `select role, subject, subject_size, salt, digest, deadline
       from gates
      where task = $1 and gate = $2 and entry = $3 and state = 'open'`,
    [task, gate, entry],
  )
  return row === undefined ? undefined : { entry, row }
})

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

/**
 * An answer that the engine did not take, with its reason. A read of a
 * gate answers only `not_open` and `subject_removed`.
 */
export interface GateRefusal {
  readonly refused: PayloadOf<'gate.refused'>['reason']
}

/** An answer that the engine refuses, as the change that refuses it records it. */
interface RefusedAnswer {
  readonly gate: string
  /**
   * The count of the entries of the gate in the task: 0 for a gate that the
   * task has not entered yet.
   */
  readonly entry: number
  readonly reason: GateRefusal['refused']
  /** The digest that the answer carried. */
  readonly digest: string | undefined
  /** The person who answered. */
  readonly actor: Actor
  readonly trust: Trust
}

/**
 * Records a refused answer in the change that refuses it, and gives the
 * refusal. The first refusal of a person at a gate and an entry inserts the
 * row of the refusals with the count 1 and appends `gate.refused` with the
 * gate, the reason and the digest that the answer carried, when it was not
 * empty, cut at 64 characters. A further one adds 1 to the row and appends nothing, whatever
 * its reason is. Why: process events are kept for ever, and the event that
 * closes the gate carries the counts (`endRefusals`).
 */
export const refuseAnswer = Effect.fnUntraced(function* (
  context: TaskContext,
  refused: RefusedAnswer,
) {
  const { gate, entry, reason, digest, actor } = refused
  const [row] = yield* context.tx.query(
    `insert into refusals (task, gate, entry, person, actor, count)
     values ($1, $2, $3, $4, $5, 1)
     on conflict (task, gate, entry, person)
     do update set count = refusals.count + 1
     returning count`,
    [context.task.id, gate, entry, actor.id, JSON.stringify(actor)],
  )
  if (Number(row?.count) === 1) {
    const { cursor } = yield* context.append({
      type: 'gate.refused',
      payload: {
        gate,
        reason,
        // Why by characters: a cut between the two halves of a character
        // pair would leave a text that the canonical form refuses. Why the
        // first slice: a character takes at most two code units, so the
        // work stays bounded however long the sent digest is.
        ...(digest === undefined || digest === ''
          ? {}
          : {
              digest: [...digest.slice(0, 2 * refusedDigestCharacters)]
                .slice(0, refusedDigestCharacters)
                .join(''),
            }),
      },
      actor,
      trust: refused.trust,
    })
    return { refused: reason, cursor }
  }
  return { refused: reason } satisfies GateRefusal
})

/**
 * Ends the refusals of a gate and its entry in the change that closes the
 * gate: it deletes their rows and gives the member of the closing event that
 * carries them, one item for each person with the actor and the count, in
 * the order of the ids of the actors. The member is left out when nobody was
 * refused.
 */
const endRefusals = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  gate: string,
  entry: number,
) {
  const rows = yield* tx.query(
    `delete from refusals where task = $1 and gate = $2 and entry = $3
     returning person, actor, count`,
    [task, gate, entry],
  )
  const refusals = rows
    .map((row) => ({
      person: String(row.person),
      actor: row.actor as Actor,
      count: Number(row.count),
    }))
    .sort((a, b) => (a.person < b.person ? -1 : a.person > b.person ? 1 : 0))
    .map(({ actor, count }) => ({ actor, count }))
  return refusals.length === 0 ? {} : { refusals }
})

/**
 * Ends a gate and its entry in the change that closes it, whatever closes
 * it: it deletes the timer of the gate and ends the rows of its refusals,
 * and gives the member of the closing event that carries them
 * (`endRefusals`). The caller sets the state of the row.
 */
export const endGate = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  gate: string,
  entry: number,
) {
  yield* tx.query(
    `delete from background where task = $1 and kind = 'expire' and key = $2`,
    [task, gateKey(gate, entry)],
  )
  return yield* endRefusals(tx, task, gate, entry)
})

/**
 * The open gate of the entry at which the task of the change stands, read
 * before a move or a cancel changes anything: its name and its entry, or
 * nothing when the task waits at no gate.
 */
export const standingGate = Effect.fnUntraced(function* (
  context: TaskContext,
  state: ProcessState,
) {
  if (state.stage === undefined) return undefined
  const open = yield* openRow(
    context.tx,
    context.task.id,
    { ...state, state: context.task.state },
    state.stage,
  )
  return open === undefined
    ? undefined
    : { gate: state.stage, entry: open.entry }
})

/**
 * Closes the open gate that a move or a cancel leaves, in its change: it
 * sets the row to `closed`, deletes the timer of the gate and appends
 * `gate.closed` with the reason and the refusals of the gate and its entry,
 * whose rows end with it, as the actor of the change. Its trust level is
 * the default: the event holds no text. It gives the member of
 * `task.moved` or `task.cancelled` that names the gates that it closed,
 * left out when there was none. A closed gate has no verdict and no result.
 */
export const closeGate = Effect.fnUntraced(function* (
  context: TaskContext,
  open: { readonly gate: string; readonly entry: number } | undefined,
  reason: PayloadOf<'gate.closed'>['reason'],
  actor: Actor,
) {
  if (open === undefined) return {}
  const { tx, task } = context
  const { gate, entry } = open
  yield* tx.query(
    `update gates set state = 'closed'
      where task = $1 and gate = $2 and entry = $3`,
    [task.id, gate, entry],
  )
  yield* context.append({
    type: 'gate.closed',
    payload: {
      gate,
      entry,
      reason,
      ...(yield* endGate(tx, task.id, gate, entry)),
    },
    actor,
  })
  return { gates: [gate] }
})

/**
 * Expires the gate that a timer names by its key, `<gate>:<entry>`, in the
 * change of the worker that claimed the timer, or of a decision that found
 * the subject of the gate removed. When the task still waits at that gate
 * and entry and its row is open, the row becomes `expired`, the change
 * appends `gate.expired` with its reason and the refusals of the gate and
 * its entry, ends the gate (`endGate`), and sets the task open. It gives
 * whether it expired the gate, and the caller then takes the task on with
 * the walk, which makes it need a decision (`gate_expired`). Otherwise it
 * does nothing, so a timer can run twice without harm. The reason is
 * `subject_removed` when a removal emptied the subject of the gate, which
 * makes its timer due at once, and `timeout` otherwise.
 */
export const expireGate = Effect.fnUntraced(function* (
  context: TaskContext,
  key: string,
) {
  const { tx, task } = context
  // Why the last colon: the entry is a number, and the name comes before it.
  const split = key.lastIndexOf(':')
  const gate = key.slice(0, split)
  const entry = Number(key.slice(split + 1))
  const state = yield* readState(tx, task.id)
  const open = yield* openRow(
    tx,
    task.id,
    { ...state, state: task.state },
    gate,
  )
  if (open === undefined || open.entry !== entry) return false
  yield* tx.query(
    `update gates set state = 'expired'
      where task = $1 and gate = $2 and entry = $3`,
    [task.id, gate, entry],
  )
  yield* context.append({
    type: 'gate.expired',
    payload: {
      gate,
      entry,
      reason: subjectRemoved(open.row) ? 'subject_removed' : 'timeout',
      ...(yield* endGate(tx, task.id, gate, entry)),
    },
    actor: engine,
  })
  yield* context.save({ state: 'open' })
  return true
})

/**
 * Whether a removal emptied the subject of an open gate: the row keeps the
 * size and lost the copy. Only a signal gate has no subject size.
 */
export const subjectRemoved = (row: Row) =>
  row.subject_size !== null && row.subject === null

/** A read of the gate of a task, by the name of the gate. */
export const GateRead = Schema.Struct({ task: Name.task, gate: Text })
export type GateRead = typeof GateRead.Type

/**
 * Reads the open gate of a name at the entry at which the task stands, and
 * changes nothing. A gate at which the task does not wait, or without an
 * open row at that entry, answers `not_open`, and an approval whose subject
 * a removal emptied answers `subject_removed`. A name that is no gate of the
 * process of the task is refused as an input, and a task that is not there
 * is a `NotFoundError`.
 */
export const readGate = ownerInput(GateRead, (input) =>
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
        const { stage, gate } = yield* gateStage(graph, input.task, input.gate)
        const open = yield* openRow(
          tx,
          input.task,
          {
            state: String(task.state),
            stage: task.stage === null ? undefined : String(task.stage),
            visits: task.visits as Readonly<Record<string, number>>,
          },
          stage.name,
        )
        if (open === undefined) {
          return { refused: 'not_open' } satisfies GateRefusal
        }
        const { entry, row } = open
        if (subjectRemoved(row)) {
          return { refused: 'subject_removed' } satisfies GateRefusal
        }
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
  }),
)
