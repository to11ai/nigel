// A person comments on a task (see People: watching and steering in
// docs/design/people-and-boards.md#people-watching-and-steering).

import { Effect, Schema } from 'effect'
import { InputActor, Name, Text } from '../store/input.ts'
import { withTask } from '../store/with-task.ts'
import { Writer } from './create.ts'
import { TaskRefusedError } from './errors.ts'
import { ownerInput } from './input.ts'
import { commentFault, postComment, refuseEnded } from './move.ts'

/** A comment of a person on a task. */
export const TaskComment = Schema.Struct({
  task: Name.task,
  /** Masked by the layer that calls, before it calls. */
  text: Text,
  writer: Writer,
  actor: InputActor,
})
export type TaskComment = typeof TaskComment.Type

/**
 * Appends `comment.added` with the text, the actor and the level of the
 * writer, in one change. Returns its cursor and destination. A running or
 * waiting agent run gets a steering message and the destination is `run`;
 * otherwise it is `thread`, and the next prompt holds it. A comment closes
 * no question or gate and changes no state. An empty text, one of white space only and one
 * above its limit are refused with the input `text`, and so is a task that
 * is finished or cancelled with the input `state`. Nothing is written then.
 */
export const commentTask = ownerInput(TaskComment, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const fault = commentFault(input.text)
      if (fault !== undefined) {
        return yield* new TaskRefusedError({ input: 'text', message: fault })
      }
      yield* refuseEnded(context, 'commented on')
      return yield* postComment(context, input)
    }),
  ),
)
