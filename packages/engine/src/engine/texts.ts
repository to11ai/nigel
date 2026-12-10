// The texts that a change of an owner brings (see Text that cannot be stored
// in docs/design/implementation.md#states-and-events).

import { Effect } from 'effect'
import { holdsZero, zeroRefused } from '../definition/words.ts'
import type { Actor } from '../store/event.ts'
import { actorHoldsZero } from '../store/unstorable.ts'
import { TaskRefusedError } from './errors.ts'

/** The texts of a change of an owner that the database keeps. */
export interface OwnerTexts {
  readonly actor: Actor
  readonly title?: string | undefined
  readonly body?: string | undefined
  readonly labels?: ReadonlyArray<string> | undefined
  readonly digest?: string | undefined
  readonly note?: string | undefined
  readonly comment?: string | undefined
  readonly text?: string | undefined
}

/**
 * Refuses a change of an owner one of whose texts holds a zero character,
 * by the input that holds it. A change calls it before it reads the state
 * of its task. Why there: the answer is then the same in every state, and
 * a refusal that is recorded, as at a gate, never holds the text.
 */
export const refuseZero = (
  texts: OwnerTexts,
): Effect.Effect<void, TaskRefusedError> =>
  Effect.suspend(() => {
    const held = (
      [
        [
          'actor',
          'the id or the name of the actor',
          actorHoldsZero(texts.actor),
        ],
        ['title', 'the title', holdsZero(texts.title ?? '')],
        ['body', 'the body', holdsZero(texts.body ?? '')],
        ['labels', 'a label', (texts.labels ?? []).some(holdsZero)],
        ['digest', 'the digest', holdsZero(texts.digest ?? '')],
        ['note', 'the note', holdsZero(texts.note ?? '')],
        ['comment', 'the comment', holdsZero(texts.comment ?? '')],
        ['text', 'the text', holdsZero(texts.text ?? '')],
      ] as const
    ).find(([, , holds]) => holds)
    return held === undefined
      ? Effect.void
      : Effect.fail(
          new TaskRefusedError({
            input: held[0],
            message: `${held[1]} ${zeroRefused}`,
          }),
        )
  })
