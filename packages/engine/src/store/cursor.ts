// A cursor names a place in the thread of one task. A client keeps it and
// sends it back, and no code outside the store reads the position in it.

import { Effect, Schema } from 'effect'
import { sha256 } from './hash.ts'

/** A cursor that this task did not give. */
export class CursorError extends Schema.TaggedError<CursorError>()(
  'CursorError',
  {
    message: Schema.String,
  },
) {}

/** The error of a cursor that the thread of the task did not give. */
export const foreignCursor = () =>
  new CursorError({
    message: 'the cursor was not given by the thread of this task',
  })

/**
 * The cursor of a position in the thread of a task: `e`, the position in
 * base 36, `.`, and the first 8 hex characters of the SHA-256 of
 * `<task>:<position>`.
 */
export function cursorOf(task: string, position: number): string {
  return `e${position.toString(36)}.${sha256(`${task}:${position}`).slice(0, 8)}`
}

/**
 * The position that a cursor of the task names. A string of another form, a
 * wrong check part and the cursor of another task are a `CursorError`.
 */
export function positionOf(
  task: string,
  cursor: string,
): Effect.Effect<number, CursorError> {
  return Effect.suspend(() => {
    const digits = /^e([0-9a-z]+)\.[0-9a-f]{8}$/u.exec(cursor)?.[1]
    const position =
      digits === undefined ? Number.NaN : Number.parseInt(digits, 36)
    // Why the cursor is made again: it then has exactly one form for each
    // position, and the check part belongs to this task.
    return Number.isSafeInteger(position) && cursorOf(task, position) === cursor
      ? Effect.succeed(position)
      : Effect.fail(foreignCursor())
  })
}
