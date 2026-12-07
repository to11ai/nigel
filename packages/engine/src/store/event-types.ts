// The registry of event types. Each type has its class, the version of its
// payload, the schema of its payload, its content members and whether it ends
// an attempt. `append` refuses a type that the registry lacks, so a type that
// no code writes yet needs no list of its own. A type is added here by the
// issue that first writes it, in the order of the names.

import { Schema } from 'effect'
import { ContentReference } from './content.ts'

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
  /**
   * The members that hold a reference to stored content. `append` takes such
   * a reference only from `store` of the same change.
   */
  readonly references?: ReadonlyArray<string>
  readonly endsAttempt: boolean
}

// Why a function: it ties the content members to the members of the schema.
const eventType = <P extends Schema.Top>(
  entry: EventTypeEntry & {
    readonly payload: P
    readonly content: ReadonlyArray<MemberOf<P['Type']>>
    readonly references?: ReadonlyArray<MemberOf<P['Type']>>
  },
) => entry

// The title of an artifact. A link can have one, and a document has one.
const artifactTitle = Schema.String.annotate({
  description: 'The title of the artifact.',
})

export const eventTypes = {
  'artifact.added': eventType({
    class: 'process',
    v: 1,
    // A link or a document, and never both.
    payload: Schema.Union([
      Schema.Struct({
        title: Schema.optionalKey(artifactTitle),
        // Why the pattern: a board shows a link so that a person can
        // follow it, and a `javascript:` or `data:` link would run there.
        url: Schema.String.check(
          Schema.isPattern(/^https?:\/\/\S+$/u),
        ).annotate({
          description:
            'The link: an http or https address without white space.',
        }),
      }),
      Schema.Struct({
        title: artifactTitle,
        document: ContentReference.annotate({
          description: 'The text of the document, stored once for its task.',
        }),
      }),
    ]),
    content: ['title', 'url', 'document'],
    references: ['document'],
    endsAttempt: false,
  }),
  'comment.added': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({ description: 'The text of the comment.' }),
    }),
    content: ['text'],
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
