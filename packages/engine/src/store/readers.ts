import { Schema } from 'effect'
import type { Event } from './event.ts'
import { eventTypes } from './event-types.ts'

type Payload = Readonly<Record<string, unknown>>
type Types = Readonly<Record<string, { readonly v: number }>>

/** A single step from the version named by `<type>.v<n>` to the next. */
export type Reader = (payload: Payload) => Payload
export const readers: Readonly<Record<string, Reader>> = {}

export class UnreadableEventError extends Schema.TaggedError<UnreadableEventError>()(
  'UnreadableEventError',
  { type: Schema.String, v: Schema.Int, message: Schema.String },
) {}

// Why backwards: a gap rules out every version before it, even one with a reader.
function chain(type: string, current: number, table: typeof readers) {
  const steps: Reader[] = []
  for (let v = current - 1; v >= 1; v--) {
    const name = `${type}.v${v}`
    const step = Object.hasOwn(table, name) ? table[name] : undefined
    if (!step) break
    steps.push(step)
  }
  return steps
}

export function readable(types: Types = eventTypes, table = readers) {
  const versions = []
  for (const [type, { v: current }] of Object.entries(types)) {
    const first = current - chain(type, current, table).length
    for (let v = first; v <= current; v++) {
      versions.push({ type, v })
    }
  }
  return versions
}

/** For the fold alone. The salt and hashes still describe the stored event. */
export function newest(
  event: Event,
  types: Types = eventTypes,
  table = readers,
): Event {
  const { type, v } = event
  const current = Object.hasOwn(types, type) ? types[type]?.v : undefined
  if (current === v) return event
  if (current !== undefined && v < current && Number.isInteger(v)) {
    const steps = chain(type, current, table)
    if (steps.length >= current - v) {
      const payload = steps
        .slice(0, current - v)
        .reduceRight(
          (value, read) => read(value),
          structuredClone(event.payload) as Payload,
        )
      return { ...event, v: current, payload }
    }
  }
  throw new UnreadableEventError({
    type,
    v,
    message: `Cannot read ${type} version ${v}`,
  })
}
