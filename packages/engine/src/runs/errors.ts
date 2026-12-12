import { Schema } from 'effect'

/**
 * A call of an attempt that the fence refuses: the attempt ended, a newer
 * attempt holds the run, or the task no longer wants the run. Code tells one
 * from another by `why`, never by the text of `message`. Nothing was written.
 */
export class AttemptRefusedError extends Schema.TaggedError<AttemptRefusedError>()(
  'AttemptRefusedError',
  {
    why: Schema.Literals(['ended', 'superseded', 'unwanted']),
    message: Schema.String,
  },
) {}

/**
 * A call of a runner that the API refuses because of one of its inputs.
 * `input` names the input, and `event` the place of the event in its batch
 * when one event refuses the batch. Nothing was written.
 */
export class RunnerInputError extends Schema.TaggedError<RunnerInputError>()(
  'RunnerInputError',
  {
    input: Schema.Literals([
      'runner',
      'text',
      'providers',
      'harnesses',
      'subAgents',
      'reason',
      'active_ms',
      'result',
      'outcome',
      'key',
      'events',
      'id',
      'file',
      'confirmed',
    ]),
    event: Schema.optionalKey(Schema.Int),
    message: Schema.String,
  },
) {}

/**
 * A report of a pause for an attempt that does not wait for answers. The
 * attempt stays alive, and nothing was written.
 */
export class PauseRefusedError extends Schema.TaggedError<PauseRefusedError>()(
  'PauseRefusedError',
  { why: Schema.Literal('not_waiting'), message: Schema.String },
) {}
