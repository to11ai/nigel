import { Schema } from 'effect'

/**
 * A task, a project, a content or a run that is not there. `id` is the text
 * that named it, as the caller gave it.
 */
export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError',
  {
    what: Schema.Literals(['task', 'project', 'content', 'run']),
    id: Schema.String,
    message: Schema.String,
  },
) {}
