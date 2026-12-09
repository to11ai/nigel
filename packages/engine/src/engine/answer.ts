// A person answers a gate (see What an approval binds in
// docs/design/tasks-and-process.md). The answer is compared with the open
// gate under the lock of the task, and the walk takes the task on.

import { DateTime, Effect } from 'effect'
import { defaults } from '../store/defaults.ts'
import type { Actor } from '../store/event.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { type Head, threadHead } from '../store/thread.ts'
import { withTask } from '../store/with-task.ts'
import { trustOf, type Writer } from './create.ts'
import { TaskRefusedError } from './errors.ts'
import {
  endRefusals,
  type GateRefusal,
  gateStage,
  openRow,
  refuseAnswer,
  subjectRemoved,
} from './gates.ts'
import { graphOf } from './graph.ts'
import { byStage, gateKey, readState } from './state.ts'
import { walk } from './walk.ts'

/** A decision of a person at an approval. */
export interface GateDecision {
  readonly task: string
  /** The name of the gate. */
  readonly gate: string
  readonly decision: 'approved' | 'rejected'
  /** The digest of the open gate that was shown. */
  readonly digest?: string | undefined
  /** Masked by the layer that calls, before it calls. */
  readonly note?: string | undefined
  readonly writer: Writer
  /** The person who decided: an actor of the kind `user`. */
  readonly actor: Actor
  readonly board: PayloadOf<'gate.answered'>['board']
  readonly shown: PayloadOf<'gate.answered'>['shown']
}

/** A decision that the engine took: the head of the thread after it. */
export interface GateAnswered {
  readonly head: Head
}

/**
 * Decides an approval in one change to its task. A name that is no gate of
 * the process, the name of a signal gate, an actor that is no user and a
 * note that is too long are refused as an input, and nothing is written.
 * Then a gate without an open row at the entry at which the task stands
 * answers `not_open`, a gate whose subject a removal emptied
 * `subject_removed`, a missing or empty digest `digest_missing`, and any
 * other digest than the stored one `digest_mismatch`: such a refusal is a
 * reply, the gate and the task stay as they were, and the change records it
 * (`refuseAnswer`). The deadline refuses nothing. Otherwise the row of the
 * gate keeps the answer, the change appends `gate.answered` with the
 * refusals of the gate and its entry and ends their rows, deletes the timer
 * of the gate, sets the task open and takes it on with the walk, and the
 * reply holds the head of the thread after the events of the walk.
 */
export const decideGate = (input: GateDecision) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, at } = context
      const graph = graphOf(
        yield* loadDefinition(tx, task.project, task.definitionVersion),
      )
      const { stage, gate } = yield* gateStage(
        graph,
        task.id,
        input.gate,
        'approval',
      )
      // Why the layer that calls is not trusted with it: only a person
      // decides, and the actor is the user of the token.
      if (input.actor.kind !== 'user') {
        return yield* new TaskRefusedError({
          input: 'actor',
          message: `only a user decides a gate, and the actor is of the kind ${input.actor.kind}`,
        })
      }
      if (
        input.note !== undefined &&
        Buffer.byteLength(input.note, 'utf8') > defaults.gate.noteBytes
      ) {
        return yield* new TaskRefusedError({
          input: 'note',
          message: `the note of a decision has at most ${defaults.gate.noteBytes} bytes in UTF-8`,
        })
      }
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
      if (subjectRemoved(open.row)) return yield* refuse('subject_removed')
      if (input.digest === undefined || input.digest === '') {
        return yield* refuse('digest_missing')
      }
      const digest = String(open.row.digest)
      if (input.digest !== digest) return yield* refuse('digest_mismatch')
      yield* tx.query(
        `update gates
            set state = $4, note = $5, answered_by = $6, answered_at = $7,
                board = $8, shown = $9
          where task = $1 and gate = $2 and entry = $3`,
        [
          task.id,
          stage.name,
          open.entry,
          input.decision,
          input.note ?? null,
          JSON.stringify(input.actor),
          DateTime.toDate(at),
          input.board,
          input.shown,
        ],
      )
      yield* tx.query(
        `delete from background
          where task = $1 and kind = 'expire' and key = $2`,
        [task.id, gateKey(stage.name, open.entry)],
      )
      yield* context.append({
        type: 'gate.answered',
        payload: {
          gate: stage.name,
          entry: open.entry,
          state: input.decision,
          ...(input.note === undefined ? {} : { note: input.note }),
          digest,
          role: gate.role,
          board: input.board,
          shown: input.shown,
          ...(yield* endRefusals(tx, task.id, stage.name, open.entry)),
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
