// The structure of a thread. A removal replaces the payload of an event by a
// mark and keeps the structure of that payload in the removal event, so code
// that reads from the thread what happened reads through `withStructure`
// (see What the thread proves in docs/design/tasks-and-process.md).

import type { Actor, Event } from './event.ts'

/**
 * What stays in the place of a payload that was removed: when and by whom,
 * and the cursor of the removal event, which says why. Why no reason: it is
 * content of the removal event, and a copy here would stay when that event
 * is removed itself.
 */
export interface RemovalMark {
  readonly removed: {
    readonly at: string
    readonly by: Actor
    /** The cursor of the `payload.removed` event that allowed the removal. */
    readonly cursor: string
  }
}

type Members = Readonly<Record<string, unknown>>

/** Whether a value is an object with members, and no list. */
export function isObject(value: unknown): value is Members {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a payload is the removal mark. */
export function isRemovalMark(payload: unknown): payload is RemovalMark {
  return (
    isObject(payload) &&
    Object.keys(payload).length === 1 &&
    isObject(payload.removed)
  )
}

/**
 * The removal event that a mark names, when that event names the cursor of
 * the marked event: its kept members and, while it still holds one, its
 * reason. `removals` holds the removal events by their own cursor, each with
 * its structure.
 */
function allowingOf(
  cursor: string,
  mark: unknown,
  removals: ReadonlyMap<string, Event>,
):
  | { readonly event: Event; readonly kept: Members; readonly reason?: string }
  | undefined {
  const named = isRemovalMark(mark) ? mark.removed.cursor : undefined
  const event = typeof named === 'string' ? removals.get(named) : undefined
  if (event === undefined || !isObject(event.payload)) return undefined
  const { cursor: target, kept, reason } = event.payload
  if (target !== cursor || !isObject(kept)) return undefined
  return { event, kept, ...(typeof reason === 'string' ? { reason } : {}) }
}

/**
 * The events of a whole thread, each removed event with the payload
 * `{ ...kept, removed }`, where `kept` comes from the removal event that its
 * mark names, and `removed` holds the reason of that event while the event
 * still holds it. A removal event can be removed itself, so it works from
 * the newest event to the oldest. A mark whose removal event is not there
 * stays a mark alone.
 */
export function withStructure(
  events: ReadonlyArray<Event>,
): ReadonlyArray<Event> {
  // The removal events so far, by their own cursor, with their structure.
  const removals = new Map<string, Event>()
  const structured: Array<Event> = []
  for (const event of [...events].reverse()) {
    const allowing = allowingOf(event.cursor, event.payload, removals)
    const payload =
      allowing === undefined
        ? event.payload
        : {
            ...allowing.kept,
            removed: {
              ...(event.payload as RemovalMark).removed,
              ...(allowing.reason === undefined
                ? {}
                : { reason: allowing.reason }),
            },
          }
    const read = payload === event.payload ? event : { ...event, payload }
    structured.push(read)
    if (event.type === 'payload.removed') removals.set(event.cursor, read)
  }
  return structured.reverse()
}

/**
 * The removal events of a whole thread, oldest first, by their own cursor,
 * each with its structure.
 */
export function removalsByCursor(
  removals: ReadonlyArray<Event>,
): ReadonlyMap<string, Event> {
  return new Map(withStructure(removals).map((event) => [event.cursor, event]))
}

/**
 * The removal event that the mark of an event names, with the members that
 * it kept, or nothing when no removal event of `removals` allows the mark:
 * the mark names none, or the event that it names is for another cursor.
 */
export function allowingRemoval(
  event: Event,
  removals: ReadonlyMap<string, Event>,
): { readonly event: Event; readonly kept: Members } | undefined {
  return allowingOf(event.cursor, event.payload, removals)
}
