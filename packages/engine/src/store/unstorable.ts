// Text that the database cannot hold (see Text that cannot be stored in
// docs/design/implementation.md#states-and-events).

import { Schema } from 'effect'

/**
 * A call of the store that is refused because one of its texts holds a zero
 * character. `input` names the input. Nothing was written.
 */
export class UnstorableTextError extends Schema.TaggedError<UnstorableTextError>()(
  'UnstorableTextError',
  {
    input: Schema.Literals(['reason', 'actor', 'subAgents']),
    message: Schema.String,
  },
) {}
