// The structure of a thread. A removal replaces the payload of an event by a
// mark and keeps the structure of that payload in the removal event, so code
// that reads from the thread what happened reads through `withStructure`
// (see What the thread proves in docs/design/tasks-and-process.md).

import type { Actor, Event } from './event.ts'

/** What stays in the place of a payload that was removed. */
export interface RemovalMark {
  readonly removed: {
    readonly at: string
    readonly by: Actor
    readonly reason: string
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
 * The events of a whole thread, each removed event with the payload
 * `{ ...kept, removed }`, where `kept` comes from the removal event that names
 * its cursor. A removal event can be removed itself, so it works from the
 * newest event to the oldest. A mark that no removal event names stays a
 * mark alone.
 */
export function withStructure(
  events: ReadonlyArray<Event>,
): ReadonlyArray<Event> {
  const kept = new Map<string, Members>()
  const structured: Array<Event> = []
  for (const event of [...events].reverse()) {
    const members = isRemovalMark(event.payload)
      ? kept.get(event.cursor)
      : undefined
    const payload =
      members === undefined
        ? event.payload
        : { ...members, removed: (event.payload as RemovalMark).removed }
    structured.push(payload === event.payload ? event : { ...event, payload })
    if (event.type === 'payload.removed' && isObject(payload)) {
      const { cursor, kept: members } = payload
      if (typeof cursor === 'string' && isObject(members)) {
        kept.set(cursor, members)
      }
    }
  }
  return structured.reverse()
}

/**
 * The kept members of each removed event, by its cursor, from the removal
 * events of a whole thread, oldest first.
 */
export function keptByCursor(
  removals: ReadonlyArray<Event>,
): ReadonlyMap<string, Members> {
  const kept = new Map<string, Members>()
  for (const { payload } of withStructure(removals)) {
    if (!isObject(payload)) continue
    const { cursor, kept: members } = payload
    if (typeof cursor === 'string' && isObject(members)) {
      kept.set(cursor, members)
    }
  }
  return kept
}
