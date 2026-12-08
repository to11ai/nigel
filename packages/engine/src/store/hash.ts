// The hash of a payload and the hash of an event. The recipe is in "How an
// event is hashed" in docs/design/implementation.md. Hashes and random bytes
// come from the crypto module of Node.js. Why: the random service of Effect
// is not made for values that nobody may guess.

import { createHash, randomBytes } from 'node:crypto'
import { Effect } from 'effect'
import { type CanonicalError, canonical } from './canonical.ts'
import type { HashedEvent } from './event.ts'

/** The SHA-256 of the UTF-8 bytes of a text, as 64 hex characters. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** A new salt: 16 random bytes as 32 hex characters. */
export const newSalt: Effect.Effect<string> = Effect.sync(() =>
  randomBytes(16).toString('hex'),
)

/**
 * A new idempotency key of an entry: 32 random bytes as 64 hex characters.
 * Nobody can work it out from the task and the stage.
 */
export const newKey: Effect.Effect<string> = Effect.sync(() =>
  randomBytes(32).toString('hex'),
)

/**
 * The SHA-256 of the bytes of the salt, followed by the payload in the
 * canonical form.
 */
export function payloadHash(
  salt: string,
  payload: unknown,
): Effect.Effect<string, CanonicalError> {
  return Effect.map(canonical(payload), (form) => saltedHash(salt, form))
}

/**
 * The payload hash of a payload that is written in the canonical form
 * already: the SHA-256 of the bytes of the salt, followed by that form.
 */
export function saltedHash(salt: string, form: string): string {
  return createHash('sha256')
    .update(Buffer.from(salt, 'hex'))
    .update(form, 'utf8')
    .digest('hex')
}

/**
 * The SHA-256 of the canonical form of the fields of an event that the hash
 * covers, by the recipe of version 1. The payload and the salt are not among
 * them, so a removal changes no hash.
 */
export function eventHash(
  event: HashedEvent,
): Effect.Effect<string, CanonicalError> {
  const fields: Record<keyof HashedEvent, unknown> = {
    hash_v: event.hash_v,
    task: event.task,
    cursor: event.cursor,
    class: event.class,
    type: event.type,
    v: event.v,
    run: event.run,
    attempt: event.attempt,
    actor: event.actor,
    trust: event.trust,
    payload_hash: event.payload_hash,
    prev_hash: event.prev_hash,
    at: event.at,
  }
  return Effect.map(canonical(fields), sha256)
}
