// A person answers a gate (see What an approval binds in
// docs/design/tasks-and-process.md). The answer is compared with the open
// gate under the lock of the task, and the walk takes the task on.

import { DateTime, Effect, Schema } from 'effect'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import {
  canonical,
  canonicalExceeds,
  unsafeNumberAt,
  zeroCharacterAt,
} from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import { eventTypes, type PayloadOf } from '../store/event-types.ts'
import { InputActor, Name, StoredJson, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { type Head, threadHead } from '../store/thread.ts'
import { withTask } from '../store/with-task.ts'
import { trustOf, Writer } from './create.ts'
import { TaskRefusedError } from './errors.ts'
import {
  endGate,
  expireGate,
  type GateRefusal,
  gateStage,
  openRow,
  refuseAnswer,
  subjectRemoved,
} from './gates.ts'
import { graphOf } from './graph.ts'
import { ownerInput } from './input.ts'
import { byStage, gateKey, readState } from './state.ts'
import { refuseZero } from './texts.ts'
import { walk } from './walk.ts'

const { board, shown } = eventTypes['gate.answered'].payload.fields

/** What every answer of a person at a gate carries. */
const GateAnswer = Schema.Struct({
  task: Name.task,
  /** The name of the gate. */
  gate: Text,
  /** The digest of the open gate that was shown. */
  digest: Schema.optional(Text),
  writer: Writer,
  /** The person who answered: an actor of the kind `user`. */
  actor: InputActor,
  board,
  shown,
})
type GateAnswer = typeof GateAnswer.Type

/** A decision of a person at an approval. */
export const GateDecision = Schema.Struct({
  ...GateAnswer.fields,
  decision: Schema.Literals(['approved', 'rejected']),
  /** Masked by the layer that calls, before it calls. */
  note: Schema.optional(Text),
})
export type GateDecision = typeof GateDecision.Type

/** The payload of a signal gate that a person sends. */
export const GateSignal = Schema.Struct({
  ...GateAnswer.fields,
  /** A JSON value. Masked by the layer that calls, before it calls. */
  payload: StoredJson,
})
export type GateSignal = typeof GateSignal.Type

/** An answer that the engine took: the head of the thread after it. */
export interface GateAnswered {
  readonly head: Head
}

/** What the row of the gate and `gate.answered` keep of an answer. */
type Answered =
  | { readonly state: 'approved' | 'rejected'; readonly note?: string }
  | {
      readonly state: 'received'
      readonly payload: PayloadOf<'gate.answered'>['payload']
    }

/**
 * Decides an approval in one change to its task. A name that is no gate of
 * the process, the name of a signal gate, an actor that is no user, a note
 * that is too long, and a digest, a note or an actor that holds a zero
 * character are refused as an input, and nothing is written.
 * Then a gate without an open row at the entry at which the task stands
 * answers `not_open`, a gate whose subject a removal emptied
 * `subject_removed`, a missing or empty digest `digest_missing`, and any
 * other digest than the stored one `digest_mismatch`: such a refusal is a
 * reply, and the change records it (`refuseAnswer`). The gate and the task
 * stay as they were, except at `subject_removed`: that change also expires
 * the gate (`expireGate`) and takes the task on with the walk, which makes it
 * need a decision. The deadline refuses nothing. Otherwise the row of the
 * gate keeps the answer, the change appends `gate.answered` with the
 * refusals of the gate and its entry and ends their rows, deletes the timer
 * of the gate, sets the task open and takes it on with the walk, and the
 * reply holds the head of the thread after the events of the walk.
 */
export const decideGate = ownerInput(GateDecision, (input) =>
  answerGate(
    input,
    'approval',
    Effect.andThen(
      refuseZero(input),
      Effect.suspend(() =>
        input.note !== undefined &&
        Buffer.byteLength(input.note, 'utf8') > defaults.gate.noteBytes
          ? Effect.fail(
              new TaskRefusedError({
                input: 'note',
                message: `the note of a decision has at most ${defaults.gate.noteBytes} bytes in UTF-8`,
              }),
            )
          : Effect.succeed({
              state: input.decision,
              ...(input.note === undefined ? {} : { note: input.note }),
            } satisfies Answered),
      ),
    ),
  ),
)

/**
 * Sends the payload of a signal gate in one change to its task, as
 * `decideGate` decides an approval, and with the same refusals in the same
 * order. A signal gate has no subject, so it never answers
 * `subject_removed`. A name that is no gate of the process, the name of an
 * approval, an actor that is no user, a digest or an actor that holds a
 * zero character, and a payload that is larger than one result, that the
 * canonical form refuses, or that holds a zero character or a number which
 * is not the same in every language, are refused as an input, and nothing
 * is written. A payload that is taken sets the row to `received` with it, and
 * the walk reads `{ payload }` as the result of the gate.
 */
export const signalGate = ownerInput(GateSignal, (input) =>
  answerGate(
    input,
    'signal',
    Effect.gen(function* () {
      yield* refuseZero(input)
      const fault = yield* payloadFault(input.payload)
      if (fault !== undefined) {
        return yield* new TaskRefusedError({ input: 'payload', message: fault })
      }
      return {
        state: 'received',
        payload: input.payload as PayloadOf<'gate.answered'>['payload'],
      } satisfies Answered
    }),
  ),
)

// The member around the payload, which `gate.answered` holds one level down.
const wrapper = '{"payload":}'

// What is wrong with a payload, or nothing. Why the rules of a result: the
// payload is the result of the gate. Why the payload as a member:
// `gate.answered` holds it one level down, and the canonical form of that
// payload must take it.
const payloadFault = Effect.fnUntraced(function* (payload: unknown) {
  // Why apart: the canonical form leaves out a member that is `undefined`.
  if (payload === undefined) return 'the payload is no JSON value'
  const limit = defaults.run.resultBytes
  const tooLarge = `the payload is larger than ${limit / 1024} KB in the canonical form`
  // Why first: the canonical form of a value of any size is a second copy.
  if (canonicalExceeds({ payload }, limit + wrapper.length)) return tooLarge
  const form = yield* Effect.result(canonical({ payload }))
  if (form._tag === 'Failure') {
    const at = form.failure.at.slice('/payload'.length) || '/'
    return `the value at ${at} has no canonical form: ${form.failure.message}`
  }
  if (Buffer.byteLength(form.success, 'utf8') - wrapper.length > limit) {
    return tooLarge
  }
  const zero = zeroCharacterAt(payload)
  if (zero !== undefined) {
    return `${zeroHolder(zero)} at ${zero.at || '/'} ${zeroRefused}`
  }
  const unsafe = unsafeNumberAt(payload)
  if (unsafe !== undefined) {
    return `the number at ${unsafe || '/'} is not the same in every language; write it as text`
  }
  return undefined
})

// Takes an answer of a person at a gate of that kind in one change, as
// `decideGate` describes. `answered` checks the inputs of the kind and gives
// what the row and the event keep.
const answerGate = (
  input: GateAnswer,
  kind: 'approval' | 'signal',
  answered: Effect.Effect<Answered, TaskRefusedError>,
) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, at } = context
      const graph = graphOf(
        yield* loadDefinition(tx, task.project, task.definitionVersion),
      )
      const { stage, gate } = yield* gateStage(graph, task.id, input.gate, kind)
      // Why the layer that calls is not trusted with it: only a person
      // answers, and the actor is the user of the token.
      if (input.actor.kind !== 'user') {
        return yield* new TaskRefusedError({
          input: 'actor',
          message: `only a user answers a gate, and the actor is of the kind ${input.actor.kind}`,
        })
      }
      const answer = yield* answered
      const state = yield* readState(tx, task.id)
      const refuse = (reason: GateRefusal['refused']) =>
        refuseAnswer(context, {
          gate: stage.name,
          entry: byStage(state.visits, stage.name) ?? 0,
          reason,
          digest: input.digest,
          actor: input.actor,
          trust: trustOf[input.writer],
        })
      const open = yield* openRow(
        tx,
        task.id,
        { ...state, state: task.state },
        stage.name,
      )
      if (open === undefined) return yield* refuse('not_open')
      // Why the expiry here: a person cannot approve what can no longer be
      // shown, and the worker then finds no timer. The refusal is counted
      // first, so that `gate.expired` names it.
      if (subjectRemoved(open.row)) {
        const refusal = yield* refuse('subject_removed')
        yield* expireGate(context, gateKey(stage.name, open.entry))
        yield* walk(context)
        return refusal
      }
      if (input.digest === undefined || input.digest === '') {
        return yield* refuse('digest_missing')
      }
      const digest = String(open.row.digest)
      if (input.digest !== digest) return yield* refuse('digest_mismatch')
      yield* tx.query(
        `update gates
            set state = $4, note = $5, payload = $6, answered_by = $7,
                answered_at = $8, board = $9, shown = $10
          where task = $1 and gate = $2 and entry = $3`,
        [
          task.id,
          stage.name,
          open.entry,
          answer.state,
          'note' in answer ? answer.note : null,
          'payload' in answer ? JSON.stringify(answer.payload) : null,
          JSON.stringify(input.actor),
          DateTime.toDate(at),
          input.board,
          input.shown,
        ],
      )
      yield* context.append({
        type: 'gate.answered',
        payload: {
          gate: stage.name,
          entry: open.entry,
          ...answer,
          digest,
          role: gate.role,
          board: input.board,
          shown: input.shown,
          ...(yield* endGate(tx, task.id, stage.name, open.entry)),
        },
        actor: input.actor,
        trust: trustOf[input.writer],
      })
      yield* context.save({ state: 'open' })
      yield* walk(context)
      // Every change appends an event, so the thread has a head.
      const head = yield* threadHead(tx, task.id)
      if (head === undefined) {
        return yield* Effect.die(
          new Error(`the thread of the task ${task.id} has no head`),
        )
      }
      return { head } satisfies GateAnswered
    }),
  )
