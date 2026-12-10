// Text that the database cannot hold (see Text that cannot be stored in
// docs/design/implementation.md#states-and-events).

import { Schema } from 'effect'
import { holdsZero } from '../definition/words.ts'
import type { Actor } from './event.ts'

/**
 * A call of the store that is refused because one of its texts holds a zero
 * character. `input` names the input. Nothing was written.
 */
export class UnstorableTextError extends Schema.TaggedError<UnstorableTextError>()(
  'UnstorableTextError',
  {
    input: Schema.Literals(['reason', 'actor']),
    message: Schema.String,
  },
) {}

/** Whether the id or the name of an actor holds a zero character. */
export const actorHoldsZero = (actor: Actor): boolean =>
  holdsZero(actor.id) || holdsZero(actor.name ?? '')
