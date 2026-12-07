// The registry of event types. Each type has its class, the version of its
// payload, the schema of its payload, its content members and whether it ends
// an attempt. `append` refuses a type that the registry lacks, so a type that
// no code writes yet needs no list of its own. A type is added here by the
// issue that first writes it, in the order of the names.

import { Schema } from 'effect'

// A member of any of the shapes that a payload can take.
type MemberOf<T> = T extends unknown ? keyof T & string : never

export interface EventTypeEntry {
  readonly class: 'process' | 'stream'
  /** The version of the payload. It stays 1 until 0.1 is released. */
  readonly v: number
  /** A payload is checked by it, with an unknown member as a fault. */
  readonly payload: Schema.Top
  /** The members that a person, an agent or an outside system wrote. */
  readonly content: ReadonlyArray<string>
  readonly endsAttempt: boolean
}

// Why a function: it ties the content members to the members of the schema.
const eventType = <P extends Schema.Top>(
  entry: EventTypeEntry & {
    readonly payload: P
    readonly content: ReadonlyArray<MemberOf<P['Type']>>
  },
) => entry

export const eventTypes = {
  'comment.added': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({ description: 'The text of the comment.' }),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'task.created': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      title: Schema.String.annotate({ description: 'The title of the task.' }),
      body: Schema.String.annotate({
        description: 'The body of the task. It can be empty.',
      }),
      labels: Schema.Array(Schema.String).annotate({
        description: 'The labels of the task.',
      }),
      needs: Schema.Array(
        Schema.String.check(Schema.isPattern(/^tsk_[0-9a-hjkmnp-tv-z]{26}$/u)),
      ).annotate({
        description: 'The ids of the tasks of the project that it needs.',
      }),
      number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'The number of the task within its project.',
      }),
      definition: Schema.Struct({
        version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: 'The version of the definition snapshot.',
        }),
        digest: Schema.String.check(
          Schema.isPattern(/^[0-9a-f]{64}$/u),
        ).annotate({ description: 'The digest of the definition snapshot.' }),
      }).annotate({
        description: 'The definition snapshot that the task started with.',
      }),
    }),
    content: ['title', 'body'],
    endsAttempt: false,
  }),
}

export type EventType = keyof typeof eventTypes

/** The payload of an event type, as `append` takes it. */
export type PayloadOf<T extends EventType> =
  (typeof eventTypes)[T]['payload']['Type']

/** The entry of a type, or nothing for a type that is not registered. */
export function eventTypeOf(type: string): EventTypeEntry | undefined {
  const registered: Readonly<Record<string, EventTypeEntry>> = eventTypes
  return Object.hasOwn(registered, type) ? registered[type] : undefined
}
