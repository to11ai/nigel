// An owner gives a working agent a new instruction (see People: watching
// and steering in docs/design/people-and-boards.md#people-watching-and-steering).

import { Effect, Schema } from 'effect'
import { defaults } from '../store/defaults.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { withTask } from '../store/with-task.ts'
import { trustOf, Writer } from './create.ts'
import { RedirectRefusedError, TaskRefusedError } from './errors.ts'
import { ownerInput } from './input.ts'
import { addSteering, changeEvidence, textFault } from './move.ts'
import { retoldRedirect } from './prompt.ts'
import { redirectWait } from './questions.ts'

/** A redirect of an owner. */
export const TaskRedirect = Schema.Struct({
  task: Name.task,
  run: Name.run,
  /** Masked by the layer that calls, before it calls. */
  text: Text,
  writer: Writer,
  actor: InputActor,
})
export type TaskRedirect = typeof TaskRedirect.Type

/**
 * Appends `redirect.requested` with the text, the actor and the level of the
 * writer, and writes a steering message for the inspected running or
 * waiting agent run. It skips open questions and queues a paused
 * run again without a message. A redirected run drops the
 * result that it kept, and `result_dropped` says so. Until the runner
 * confirms the message, the run hands in no result and asks nothing. An
 * empty text, one of white space only and one above its limit are refused
 * with the input `text`, and a task with no running, waiting or paused agent with
 * `no_live_run`. A replacement gives `stale_run`. Nothing is written
 * then. Only an owner may call it.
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
      const [run] = yield* tx.query(
        `select id, state, result is not null as dropped from runs
          where task = $1 and state in ('running', 'waiting', 'paused') and kind = 'agent'`,
        [task.id],
      )
      if (!run) {
        return yield* new RedirectRefusedError({
          why: 'no_live_run',
          message: `no agent of the task ${task.id} is running, waiting or paused; comment on the task or move it`,
        })
      }
      if (run.id !== input.run)
        return yield* new RedirectRefusedError({
          why: 'stale_run',
          message: 'The agent run changed. Inspect the task again.',
        })
      if (run.dropped)
        yield* tx.query('update runs set result = null where id = $1', [
          input.run,
        ])
      const trust = trustOf[input.writer]
      const requested = yield* append({
        type: 'redirect.requested',
        payload: {
          text: input.text,
          ...(run.dropped ? { result_dropped: true } : {}),
        },
        actor: input.actor,
        trust,
      })
      const retold = retoldRedirect(
        input.actor.name ?? input.actor.id,
        input.text,
        trust,
      )
      if (run.state !== 'running') {
        yield* redirectWait(context, input.run, input.actor, {
          texts: retold,
          cursor: requested.cursor,
        })
      } else {
        yield* addSteering(context, input.run, retold, {
          kind: 'redirect',
          cursor: requested.cursor,
        })
      }
      return yield* changeEvidence(context, requested.cursor)
    }),
  ),
)
