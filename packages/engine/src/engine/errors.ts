import { Schema } from 'effect'
import { eventTypes } from '../store/event-types.ts'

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
      'creationRef',
      'files',
      'title',
      'body',
      'labels',
      'start',
      'needs',
      'stage',
      'state',
      'duration',
      'gate',
      'actor',
      'cursor',
      'failure',
      'digest',
      'note',
      'payload',
      'comment',
      'result',
      'text',
      'question',
    ]),
    message: Schema.String,
    /** For a result that does not fit: the errors of the check. */
    errors: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ path: Schema.String, message: Schema.String }),
      ),
    ),
  },
) {}

/**
 * A redirect that the engine refuses: `no_live_run` when no agent of the
 * task is running, waiting or paused, `stale_run` for a replacement.
 * Nothing was written.
 */
export class RedirectRefusedError extends Schema.TaggedError<RedirectRefusedError>()(
  'RedirectRefusedError',
  {
    why: Schema.Literals(['no_live_run', 'stale_run']),
    message: Schema.String,
  },
) {}

/**
 * The spec of a run that cannot be built, so the run does not start. `reason`
 * is the reason of the decision that the task then needs:
 * `removed_content` when the prompt would hold a title, a body or a result
 * that a removal emptied and no move has decided, `expression_error` when a
 * value of `with` of the stage cannot be worked out, `prompt_too_large`
 * when the thread cannot record the prompt after its cut: it is longer than
 * one content, or its events do not fit in `run.spec`, `file_fault`
 * when a required selector (`missing`) matched nothing, and `recovery_blocked`
 * when a variable needs a producer no longer allowed. `evaluated` is the
 * payload of the `condition.evaluated` that records the fault of a value of
 * `with`. Nothing was written.
 */
export class SpecRefusedError extends Schema.TaggedError<SpecRefusedError>()(
  'SpecRefusedError',
  {
    reason: Schema.Literals([
      'removed_content',
      'expression_error',
      'prompt_too_large',
      'file_fault',
      'recovery_blocked',
    ]),
    stage: Schema.String,
    missing: Schema.optionalKey(Schema.String),
    evaluated: Schema.optionalKey(eventTypes['condition.evaluated'].payload),
  },
) {}
