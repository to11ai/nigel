import { Schema } from 'effect'

/**
 * A change to a task that the engine refuses because of one of its inputs.
 * `input` names the input, and code tells one refusal from another by it,
 * never by the text of `message`. Nothing was written.
 */
export class TaskRefusedError extends Schema.TaggedError<TaskRefusedError>()(
  'TaskRefusedError',
  {
    input: Schema.Literals([
      'project',
      'start',
      'needs',
      'stage',
      'state',
      'duration',
      'gate',
      'actor',
      'note',
    ]),
    message: Schema.String,
  },
) {}
