// The shapes of an event, as the control plane writes it and a client reads
// it (see States and events in docs/design/implementation.md). The types come
// out of the schemas.

import { Schema } from 'effect'

/** Who caused an event. The control plane sets it, never agent input. */
export const Actor = Schema.Struct({
  kind: Schema.Literals([
    'user',
    'service',
    'agent',
    'engine',
    'runner',
    'outside',
  ]),
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
})
export type Actor = typeof Actor.Type

/**
 * Who wrote a text. The control plane sets it from who wrote the text, and
 * `external` is the default.
 */
export const Trust = Schema.Literals(['person', 'agent', 'external'])
export type Trust = typeof Trust.Type

const hex = (bytes: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[0-9a-f]{${bytes * 2}}$`)))

const id = (kind: string) =>
  Schema.String.check(
    Schema.isPattern(new RegExp(`^${kind}_[0-9a-hjkmnp-tv-z]{26}$`)),
  )

const positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

// The fields of an event that its hash covers. A field that an event does not
// have is left out of the hash as well.
const hashedFields = {
  hash_v: positive,
  task: id('tsk'),
  cursor: Schema.String.check(Schema.isPattern(/^e[0-9a-z]+\.[0-9a-f]{8}$/)),
  class: Schema.Literals(['process', 'stream']),
  type: Schema.String,
  v: positive,
  run: Schema.optionalKey(id('run')),
  attempt: Schema.optionalKey(positive),
  actor: Actor,
  trust: Trust,
  payload_hash: hex(32),
  prev_hash: hex(32),
  at: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  ),
}

/** What the hash of an event is worked out from. */
export const HashedEvent = Schema.Struct(hashedFields)
export type HashedEvent = typeof HashedEvent.Type

/** An event of a thread. It holds no position. */
export const Event = Schema.Struct({
  ...hashedFields,
  // It fits the schema of its type and version, or it is the removal mark.
  payload: Schema.Unknown,
  // 16 random bytes. It goes together with the payload.
  salt: Schema.optionalKey(hex(16)),
  hash: hex(32),
})
export type Event = typeof Event.Type
