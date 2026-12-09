// The digest of a gate, which ties an answer to one opening of a gate and to
// its subject (see "What an approval binds" in docs/design/tasks-and-process.md).

import { Effect } from 'effect'
import { type CanonicalError, canonical } from '../store/canonical.ts'
import { sha256 } from '../store/hash.ts'

/** One opening of a gate, with what it asks a person to answer. */
export interface GateOpening {
  readonly task: string
  /** The name of the gate. */
  readonly gate: string
  /** The number of the entry of the gate. */
  readonly entry: number
  /**
   * The subject of an approval, and `null` for a signal gate. Why it is never
   * `undefined`: the canonical form leaves such a member out, and the object
   * would lose a member.
   */
  readonly subject: NonNullable<unknown> | null
  /**
   * The salt of this opening: 16 random bytes as 32 lower-case hex
   * characters. Why: the task, the gate and the entry are known to every
   * reader of the thread, so a digest without a salt would let a reader find
   * a removed subject again by hashing guesses.
   */
  readonly salt: string
}

/**
 * The SHA-256 of the canonical form of one object with exactly the members
 * `task`, `gate`, `entry`, `subject` and `salt`, as 64 lower-case hex
 * characters.
 * Why the entry: the same subject at a later entry gets another digest, so an
 * answer never counts for a later opening.
 */
export function gateDigest(
  opening: GateOpening,
): Effect.Effect<string, CanonicalError> {
  // Why the members are named one by one: an opening that carries more, such
  // as the stage, must give the same digest.
  const { task, gate, entry, subject, salt } = opening
  return Effect.map(canonical({ task, gate, entry, subject, salt }), sha256)
}
