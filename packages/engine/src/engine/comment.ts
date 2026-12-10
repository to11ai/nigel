// A person comments on a task (see People: watching and steering in
// docs/design/people-and-boards.md#people-watching-and-steering).

import { Effect } from 'effect'
import type { Actor } from '../store/event.ts'
import { withTask } from '../store/with-task.ts'
import type { Writer } from './create.ts'
import { TaskRefusedError } from './errors.ts'
import { commentTooLong, postComment, refuseEnded } from './move.ts'
import { refuseZero } from './texts.ts'

/** A comment of a person on a task. */
export interface TaskComment {
  readonly task: string
  /** Masked by the layer that calls, before it calls. */
  readonly text: string
  readonly writer: Writer
  readonly actor: Actor
}

/**
 * Appends `comment.added` with the text, the actor and the level of the
 * writer, in one change. A run of the task that is running or waiting gets
 * it as a steering message, and the reply is `run`; otherwise the reply is
 * `thread`, and the next prompt holds it. It closes no question and no gate,
 * and it changes no state. An empty text, one of white space only and one
 * above its limit are refused with the input `text`, and so is a task that
 * is finished or cancelled with the input `state`. Nothing is written then.
 */
export const commentTask = (input: TaskComment) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      yield* refuseZero(input)
      if (input.text.trim() === '') {
        return yield* new TaskRefusedError({
          input: 'text',
          message: 'a comment needs a text that is not empty',
        })
      }
      const long = commentTooLong(input.text)
      if (long !== undefined) {
        return yield* new TaskRefusedError({ input: 'text', message: long })
      }
      yield* refuseEnded(context, 'commented on')
      return yield* postComment(context, input)
    }),
  )
