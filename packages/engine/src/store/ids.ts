// The ids that the control plane makes for a project, a task and a run (see
// Identifiers in docs/design/implementation.md). No id comes from a counter of
// the database.

import { randomBytes } from 'node:crypto'
import { DateTime, Effect } from 'effect'

export type IdKind = 'prj' | 'tsk' | 'run'

// Crockford's base 32 in lower case.
const alphabet = '0123456789abcdefghjkmnpqrstvwxyz'

/** What an id holds: its kind, its UUID of version 7 and the time in it. */
export interface DecodedId {
  readonly kind: IdKind
  readonly uuid: string
  readonly time: DateTime.Utc
}

/**
 * A new id of a kind for the time that the caller gives: a UUID of version 7
 * (RFC 9562) written in 26 characters, the highest bits first. Its random bits
 * come from the crypto module of Node.js. Why: the random service of Effect is
 * not made for values that nobody may guess.
 */
export function newId(kind: IdKind, time: DateTime.Utc): Effect.Effect<string> {
  return Effect.sync(() => {
    const bytes = randomBytes(16)
    bytes.writeUIntBE(DateTime.toEpochMillis(time), 0, 6)
    bytes[6] = 0x70 | ((bytes[6] as number) & 0x0f)
    bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f)
    let bits = BigInt(`0x${bytes.toString('hex')}`)
    let written = ''
    for (let place = 0; place < 26; place++) {
      written = alphabet[Number(bits & 31n)] + written
      bits >>= 5n
    }
    return `${kind}_${written}`
  })
}

/** Whether a text is an id of the kind. */
export function isId(kind: IdKind, text: string): boolean {
  return decodeId(text)?.kind === kind
}

/** The kind, the UUID and the time of an id, or nothing for another text. */
export function decodeId(text: string): DecodedId | undefined {
  const match = /^(prj|tsk|run)_([0-9a-hjkmnp-tv-z]{26})$/u.exec(text)
  if (match === null) return undefined
  const [, kind, written] = match as unknown as [string, IdKind, string]
  let bits = 0n
  for (const character of written) {
    bits = (bits << 5n) | BigInt(alphabet.indexOf(character))
  }
  // 26 characters hold 130 bits, and a UUID has 128.
  if (bits >> 128n !== 0n) return undefined
  const hex = bits.toString(16).padStart(32, '0')
  // The version is 7, and the variant is that of RFC 9562.
  if (hex[12] !== '7' || !'89ab'.includes(hex[16] as string)) return undefined
  return {
    kind,
    uuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    time: DateTime.makeUnsafe(Number.parseInt(hex.slice(0, 12), 16)),
  }
}
