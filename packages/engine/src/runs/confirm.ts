// A runner confirms that an attempt which a change ended is over (see The
// runner confirms the end in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { Effect, Schema } from 'effect'
import { readState } from '../engine/state.ts'
import { walk } from '../engine/walk.ts'
import type { Actor } from '../store/event.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { Name } from '../store/input.ts'
import { NotFoundError } from '../store/not-found.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { liveAttempt, lockRun, taskOfRun } from './fence.ts'
import { runnerInput } from './input.ts'

const AttemptOver = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The active time of the whole attempt in milliseconds. */
  activeMs: Schema.Number,
})

export type AttemptOver = typeof AttemptOver.Type

/** What a confirmation answers. */
export interface OverReply {
  /** Whether this attempt held the run until its runner confirmed. */
  readonly held: boolean
  /** Whether the raw transcript of the attempt is still wanted. */
  readonly keep: boolean
}

/**
 * Confirms that an attempt which a change ended is over. It is the one call
 * that an ended attempt makes, so it does not go through the fence, and it
 * is safe to repeat. When the attempt is the current one, has ended and
 * still has its holder, it makes the attempt over with the way `confirmed`
 * and the active time above what `run.ended` counted, and answers yes for
 * held. A repeat finds the attempt over through its confirmation, changes
 * nothing and answers yes again. In every other case it changes nothing and
 * answers no. Keep is no when the row of the raw transcript of the attempt
 * is unwanted or deleted, and yes otherwise, also without a row. An active
 * time that does not fit is a `RunnerInputError`, and a run that is not
 * there or an attempt that never started a `NotFoundError`.
 */
export const confirmOver = runnerInput(AttemptOver, (over) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(over.activeMs) || over.activeMs < 0) {
      return yield* new RunnerInputError({
        input: 'active_ms',
        message: 'the active time is a whole number of milliseconds, 0 or more',
      })
    }
    const task = yield* taskOfRun(over.run)
    return yield* withTask(task, (context) =>
      Effect.gen(function* () {
        const { tx } = context
        const run = yield* lockRun(tx, task, over.run)
        if (
          run === undefined ||
          run.attempt === undefined ||
          over.attempt < 1 ||
          over.attempt > run.attempt
        ) {
          return yield* new NotFoundError({
            what: 'attempt',
            id: `${over.run}/${over.attempt}`,
            message: `the run ${over.run} has no attempt ${over.attempt}`,
          })
        }
        const [transcript] = yield* tx.query(
          'select state from transcripts where run = $1 and attempt = $2',
          [over.run, over.attempt],
        )
        const keep = transcript === undefined || transcript.state === 'stored'
        if (
          over.attempt === run.attempt &&
          !liveAttempt.has(run.state) &&
          run.holder !== undefined
        ) {
          const [counted] = yield* tx.query(
            'select reported_ms from runs where id = $1',
            [over.run],
          )
          yield* recordOver(context, {
            run: over.run,
            attempt: over.attempt,
            way: 'confirmed',
            activeMs: Math.max(0, over.activeMs - Number(counted?.reported_ms)),
            actor: { kind: 'runner', id: run.holder },
          })
          return { held: true, keep } satisfies OverReply
        }
        // Why the actor and not the way: only a confirmation writes run.over
        // as a runner, and a removal can empty the payload but not the actor.
        const [confirmed] = yield* tx.query(
          `select 1 from events
            where task = $1 and run = $2 and attempt = $3
              and type = 'run.over' and actor ->> 'kind' = 'runner'`,
          [task, over.run, over.attempt],
        )
        return { held: confirmed !== undefined, keep } satisfies OverReply
      }),
    )
  }),
)

/**
 * Makes an attempt that a change ended over, in the change of its task: the
 * run has no holder and is over, the run and the task add the active time,
 * `run.over` says how it became known, and the walk queues the next run of
 * the task. The caller has locked the run and checked that the attempt is
 * the current one, has ended and still has its holder.
 */
export const recordOver = Effect.fnUntraced(function* (
  context: TaskContext,
  over: {
    readonly run: string
    readonly attempt: number
    readonly way: PayloadOf<'run.over'>['way']
    readonly activeMs: number
    readonly actor: Actor
  },
) {
  const { tx, task, save, append } = context
  yield* tx.query(
    `update runs set holder = null, deadline = null, over = true,
            active_ms = active_ms + $2
      where id = $1`,
    [over.run, over.activeMs],
  )
  const { activeMs } = yield* readState(tx, task.id)
  yield* save({ activeMs: activeMs + over.activeMs })
  yield* append({
    type: 'run.over',
    payload: { way: over.way, active_ms: over.activeMs },
    actor: over.actor,
    run: over.run,
    attempt: over.attempt,
  })
  yield* walk(context)
})
