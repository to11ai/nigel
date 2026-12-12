// A runner renews the leases of all its attempts with one heartbeat (see
// Heartbeat and steering messages in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect, Schema } from 'effect'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { SteeringWay } from '../store/event-types.ts'
import { Name } from '../store/input.ts'
import { NotFoundError } from '../store/not-found.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { AttemptRefusedError, RunnerInputError } from './errors.ts'
import { checkAttempt, type LockedRun } from './fence.ts'
import { runnerInput } from './input.ts'

// Why the way is no type of a text: the way in judges it, and it refuses
// any text but the two ways with the input `confirmed`.
const Confirmed = Schema.Struct({
  /** The id of the message. */
  id: Schema.Number,
  /**
   * How it arrived: `during_turn` when it joined the running turn,
   * `next_turn` when it started the next one.
   */
  way: Schema.String,
})

const isSteeringWay = Schema.is(SteeringWay)

const AttemptBeat = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The active time of the attempt so far, in milliseconds. */
  activeMs: Schema.Number,
  /** The steering messages that the runner carried out. */
  confirmed: Schema.optional(Schema.Array(Confirmed)),
})

/** An attempt that a heartbeat names. */
export type AttemptBeat = typeof AttemptBeat.Type

/** A steering message that a heartbeat answers for a live attempt. */
export interface SteeringMessage {
  /** Its number within its run, the same each time that it comes. */
  readonly id: number
  readonly kind: 'answers' | 'comment' | 'redirect'
  readonly text: string
  /** The highest question number in the round that these answers closed. */
  readonly lastQuestion?: number
}

const Heartbeat = Schema.Struct({
  /** Each attempt that the runner holds. */
  attempts: Schema.Array(AttemptBeat),
})

export type Heartbeat = typeof Heartbeat.Type

/**
 * What a heartbeat answers for an attempt: alive, or not alive with the
 * reason that the fence gives.
 */
export type Liveness =
  | {
      readonly run: string
      readonly attempt: number
      readonly alive: true
      /** The messages of the run that are not delivered, in their order. */
      readonly steering: ReadonlyArray<SteeringMessage>
    }
  | {
      readonly run: string
      readonly attempt: number
      readonly alive: false
      readonly why: AttemptRefusedError['why']
    }

/**
 * Renews the lease of each attempt that is alive: its deadline becomes the
 * time of the change plus one lease, its graces are 0, and the run keeps
 * the largest active time that the runner reported for the attempt. It
 * records how each confirmed steering message arrived and answers the
 * remaining messages, marking each as handed the first time. It handles
 * the attempts of one task in one change to that task, one task after
 * another. It saves no task, and appends no event unless the runner
 * confirmed a message. It answers in the order of the heartbeat. An active
 * time, an id or a way that does not fit, a run that is not there and an
 * attempt that never started fail the heartbeat before it renews anything.
 */
export const heartbeat = runnerInput(Heartbeat, (beat) =>
  Effect.gen(function* () {
    for (const { activeMs, confirmed = [] } of beat.attempts) {
      if (!Number.isSafeInteger(activeMs) || activeMs < 0) {
        return yield* new RunnerInputError({
          input: 'active_ms',
          message:
            'the active time is a whole number of milliseconds, 0 or more',
        })
      }
      if (confirmed.some(({ id }) => !Number.isSafeInteger(id) || id < 1)) {
        return yield* new RunnerInputError({
          input: 'confirmed',
          message: 'the id of a steering message is a whole number above 0',
        })
      }
      if (confirmed.some(({ way }) => !isSteeringWay(way))) {
        return yield* new RunnerInputError({
          input: 'confirmed',
          message: 'the way of a steering message is during_turn or next_turn',
        })
      }
    }
    const rows = yield* (yield* Database).query(
      'select id, task, attempt from runs where id = any($1)',
      [beat.attempts.map(({ run }) => run)],
    )
    const runs = new Map(rows.map((row) => [String(row.id), row]))
    // The attempts of each task. Why read before any change: an attempt
    // that has started stays started, so the fence under the lock can only
    // refuse it, and a heartbeat that names no run renews nothing.
    const byTask = new Map<string, Array<AttemptBeat>>()
    for (const named of beat.attempts) {
      const row = runs.get(named.run)
      if (row === undefined) {
        return yield* new NotFoundError({
          what: 'run',
          id: named.run,
          message: `no run has the id ${named.run}`,
        })
      }
      if (row.attempt === null || named.attempt > Number(row.attempt)) {
        return yield* new NotFoundError({
          what: 'attempt',
          id: `${named.run}/${named.attempt}`,
          message: `the run ${named.run} has no attempt ${named.attempt}`,
        })
      }
      const task = String(row.task)
      byTask.set(task, [...(byTask.get(task) ?? []), named])
    }
    const answers = new Map<AttemptBeat, Liveness>()
    for (const [task, named] of byTask) {
      yield* withTask(task, (context) =>
        Effect.gen(function* () {
          const deadline = DateTime.toDate(
            DateTime.add(context.at, { milliseconds: defaults.lease.leaseMs }),
          )
          for (const one of named) {
            const { run, attempt } = one
            const locked = yield* checkAttempt(context, run, attempt).pipe(
              Effect.catchTag('AttemptRefusedError', (error) =>
                Effect.succeed(error),
              ),
            )
            if (locked instanceof AttemptRefusedError) {
              answers.set(one, { run, attempt, alive: false, why: locked.why })
              continue
            }
            // Why the largest: the active time of an attempt only grows, and
            // an older heartbeat can arrive after a newer one.
            yield* context.tx.query(
              `update runs set deadline = $2, graces = 0,
                      reported_ms = greatest(reported_ms, $3)
                where id = $1`,
              [run, deadline, one.activeMs],
            )
            const steering = yield* deliver(context, locked, one)
            answers.set(one, { run, attempt, alive: true, steering })
          }
        }),
      )
    }
    return beat.attempts.map((one) => answers.get(one) as Liveness)
  }),
)

// Marks the messages of the run that the runner confirmed, that were handed
// and that are not delivered yet, and appends `steering.delivered` with the
// id, the kind and the way of each, in the order of the ids, when there are
// any. Then it gives the messages that are still not delivered and whose
// text no removal emptied, in the order of their ids, and marks each as
// handed when it was not before. Why a message comes again: an
// answer that was lost must lose nothing, and the runner acts on no id twice.
// Why only a handed message counts: the runner has seen no other.
const deliver = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  beat: AttemptBeat,
) {
  const { tx, at, append } = context
  const time = DateTime.toDate(at)
  const { confirmed = [] } = beat
  if (confirmed.length > 0) {
    const wayOf = new Map<number, SteeringWay>()
    for (const { id, way } of confirmed) {
      if (!wayOf.has(id)) wayOf.set(id, way as SteeringWay)
    }
    const marked = yield* tx.query(
      `update steering set delivered_at = $3
        where run = $1 and number = any($2::bigint[]) and delivered_at is null
          and handed_at is not null
       returning number, kind`,
      [run.id, [...wayOf.keys()], time],
    )
    const messages = marked
      .map((row) => {
        const id = Number(row.number)
        return {
          id,
          kind: row.kind as SteeringMessage['kind'],
          way: wayOf.get(id) as SteeringWay,
        }
      })
      .sort((a, b) => a.id - b.id)
    if (messages.length > 0) {
      yield* append({
        type: 'steering.delivered',
        payload: { messages },
        actor: { kind: 'runner', id: String(run.holder) },
        run: run.id,
        attempt: beat.attempt,
      }).pipe(Effect.catchTag('CanonicalError', (error) => Effect.die(error)))
    }
  }
  const rows = yield* tx.query(
    `update steering set handed_at = coalesce(handed_at, $2)
      where run = $1 and delivered_at is null and text <> ''
     returning number, kind, text, questions[cardinality(questions)] as last_question`,
    [run.id, time],
  )
  return rows
    .map(
      (row): SteeringMessage => ({
        id: Number(row.number),
        kind: row.kind as SteeringMessage['kind'],
        text: String(row.text),
        ...(row.kind === 'answers' &&
          row.last_question !== null && {
            lastQuestion: Number(row.last_question),
          }),
      }),
    )
    .sort((a, b) => a.id - b.id)
})
