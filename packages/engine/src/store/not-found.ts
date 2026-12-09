import { Schema } from 'effect'

/**
 * A task, a project, a content, a run or an attempt that is not there. `id` is the text
 * that named it, as the caller gave it.
 */
export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError',
  {
    what: Schema.Literals(['task', 'project', 'content', 'run', 'attempt']),
    id: Schema.String,
    message: Schema.String,
  },
) {}
