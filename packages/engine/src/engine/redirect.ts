// An owner gives a working agent a new instruction (see People: watching
// and steering in docs/design/people-and-boards.md#people-watching-and-steering).

import { Effect, Schema } from 'effect'
import { defaults } from '../store/defaults.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { withTask } from '../store/with-task.ts'
import { trustOf, Writer } from './create.ts'
import { RedirectRefusedError, TaskRefusedError } from './errors.ts'
import { ownerInput } from './input.ts'
import { addSteering, textFault } from './move.ts'
import { retoldRedirect } from './prompt.ts'
import { redirectWait, steeringEvidence } from './questions.ts'

/** A redirect of an owner. */
export const TaskRedirect = Schema.Struct({
  task: Name.task,
  /** Masked by the layer that calls, before it calls. */
  text: Text,
  writer: Writer,
  actor: InputActor,
})
export type TaskRedirect = typeof TaskRedirect.Type

/**
 * Appends `redirect.requested` with the text, the actor and the level of the
 * writer, and writes a steering message of the kind `redirect` for each
 * running or waiting agent run. It skips open questions and queues a paused
 * run again without a message. A redirected run drops the
 * result that it kept, and `result_dropped` says so. Until the runner
 * confirms the message, the run hands in no result and asks nothing. An
 * empty text, one of white space only and one above its limit are refused
 * with the input `text`, and a task with no running, waiting or paused agent with
 * `no_live_run`. Nothing is written then. Only an owner may call it.
 */
export const redirectTask = ownerInput(TaskRedirect, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const fault = textFault(
        'redirect',
        input.text,
        defaults.redirect.textBytes,
      )
      if (fault !== undefined) {
        return yield* new TaskRefusedError({ input: 'text', message: fault })
      }
      const { tx, task, append } = context
      // Why an agent run alone: only a session can take a new instruction,
      // and the command of an action cannot.
      const runs = yield* tx.query(
        `update runs set result = null
          where task = $1 and state in ('running', 'waiting', 'paused') and kind = 'agent'
          returning id, state, old.result is not null as dropped`,
        [task.id],
      )
      if (runs.length === 0) {
        return yield* new RedirectRefusedError({
          why: 'no_live_run',
          message: `no agent of the task ${task.id} is running, waiting or paused; comment on the task or move it`,
        })
      }
      const dropped = runs.some((run) => run.dropped === true)
      const trust = trustOf[input.writer]
      const requested = yield* append({
        type: 'redirect.requested',
        payload: {
          text: input.text,
          ...(dropped ? { result_dropped: true } : {}),
        },
        actor: input.actor,
        trust,
      })
      const retold = retoldRedirect(
        input.actor.name ?? input.actor.id,
        input.text,
        trust,
      )
      for (const { id, state } of runs) {
        if (state !== 'running') {
          yield* redirectWait(context, String(id), input.actor, {
            texts: retold,
            cursor: requested.cursor,
          })
          continue
        }
        yield* addSteering(context, String(id), retold, {
          kind: 'redirect',
          cursor: requested.cursor,
        })
      }
      return yield* steeringEvidence(context, requested.cursor)
    }),
  ),
)
