// A runner that shuts down gives each of its running attempts back (see A
// runner that shuts down gives its runs back in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { Effect, Schema } from 'effect'
import { endAtTaskLimit, recordEnd, taskTimeUsedUp } from '../engine/end-run.ts'
import { engine } from '../engine/enter.ts'
import { readState } from '../engine/state.ts'
import { defaults } from '../store/defaults.ts'
import type { Usage } from '../store/event-types.ts'
import { Name } from '../store/input.ts'
import { RunnerInputError } from './errors.ts'
import { redirectPending, withAttempt } from './fence.ts'
import { runnerInput } from './input.ts'
import { recordPause, stillWaits } from './pause.ts'

const GiveBack = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The active time of the attempt in milliseconds. */
  activeMs: Schema.Number,
})

export type GiveBack = typeof GiveBack.Type

/**
 * Gives a running attempt back through the fence. An attempt that still
 * waits for answers is paused with the reason `released` instead
 * (`recordPause`), and no `run.released` is appended. Otherwise the
 * run counts one more give-back and no lost attempt, and is queued again with no holder.
 * `run.released` carries the active time and the usage of the attempt, and
 * the task adds the active time. A result that the run kept while a
 * redirect of it has not reached the agent is dropped, and `result_dropped`
 * says so. The give-back above the limit fails the run
 * with `release_limit`, and a give-back after which the task has no time
 * left fails it with `budget_time`: `run.ended` follows in the same change,
 * and the walk takes the task on.
 */
export const giveBack = runnerInput(GiveBack, (back) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(back.activeMs) || back.activeMs < 0) {
      return yield* new RunnerInputError({
        input: 'active_ms',
        message: 'the active time is a whole number of milliseconds, 0 or more',
      })
    }
    return yield* withAttempt(back.run, back.attempt, (context, run) =>
      Effect.gen(function* () {
        const { tx, task, save, append } = context
        if (yield* stillWaits(context, run)) {
          return yield* recordPause(context, {
            run: run.id,
            attempt: back.attempt,
            runner: String(run.holder),
            activeMs: back.activeMs,
            ending: { type: 'run.paused', reason: 'released' },
          })
        }
        // Why: the result was kept before an owner redirected the run, and
        // the next attempt must not end with it.
        const dropped =
          run.result !== null && (yield* redirectPending(context, run.id))
        const [givenBack] = yield* tx.query(
          `update runs set holder = null, deadline = null,
                  give_backs = give_backs + 1,
                  result = case when $4 then null else result end,
                  active_ms = active_ms + $2,
                  state = case when give_backs + 1 <= $3
                               then 'queued' else 'failed' end
            where id = $1
            returning state, give_backs, usage`,
          [run.id, back.activeMs, defaults.lease.giveBacks, dropped],
        )
        const { activeMs } = yield* readState(tx, task.id)
        yield* save({ activeMs: activeMs + back.activeMs })
        const runner = String(run.holder)
        yield* append({
          type: 'run.released',
          payload: {
            runner,
            give_backs: Number(givenBack?.give_backs),
            active_ms: back.activeMs,
            usage: givenBack?.usage as Usage,
            ...(dropped ? { result_dropped: true } : {}),
          },
          actor: { kind: 'runner', id: runner },
          run: run.id,
          attempt: back.attempt,
        })
        const ended = { run: run.id, attempt: back.attempt, activeMs: 0 }
        if (givenBack?.state === 'queued') {
          if (yield* taskTimeUsedUp(context)) {
            yield* endAtTaskLimit(context, { ...ended, afterEnd: true })
          }
          return
        }
        yield* recordEnd(context, {
          ...ended,
          outcome: { state: 'failed', reason: 'release_limit' },
          actor: engine,
          afterEnd: true,
        })
      }),
    )
  }),
)
