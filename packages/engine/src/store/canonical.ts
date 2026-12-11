// The canonical form of RFC 8785, which the hashes of an event are worked out
// from (see "How an event is hashed" in docs/design/implementation.md).

import { Effect, Schema } from 'effect'

// The default numbers of the canonical form. The table of default numbers in
// docs/design/implementation.md holds the same number.
export const canonicalLimits = {
  // The levels of maps and lists inside one another in one value. The value
  // itself is the first. Why 64: the walks below go down level by level, and
  // a deeper value would run them out of stack. A file of a definition has
  // the same limit.
  nesting: 64,
} as const

/**
 * A value that the canonical form refuses: a number that is not finite, a
 * `bigint`, a string or a name with half of a character pair, a value that
 * JSON does not have, or maps and lists more than `canonicalLimits.nesting`
 * deep. `at` is the JSON pointer of that value, with U+FFFD in the place of
 * each half of a character pair and of each zero character of a name. The
 * step of the runner refuses arguments that nest too deep with it as well,
 * and masks the secrets in `at`.
 */
export class CanonicalError extends Schema.TaggedError<CanonicalError>()(
  'CanonicalError',
  {
    at: Schema.String,
    message: Schema.String,
  },
) {}

/**
 * The canonical form of a JSON value: no white space, the members of an
 * object sorted by name by UTF-16 code unit, arrays in their order, strings
 * and numbers as `JSON.stringify` writes them, and a member that is
 * `undefined` left out.
 */
export function canonical(
  value: unknown,
): Effect.Effect<string, CanonicalError> {
  return Effect.suspend(() => {
    const result = written(value, '', 1)
    return typeof result === 'string'
      ? Effect.succeed(result)
      : Effect.fail(new CanonicalError(result))
  })
}

/**
 * The value with U+FFFD in the place of each half of a character pair, in
 * every string and every name, so that the canonical form takes it. The
 * runner and the API call it for text that enters there. It refuses a value
 * in which two names of one map become the same name, and one that nests
 * too deep.
 *
 * Why it refuses two names that become one: one of the two members would be
 * lost in silence.
 */
export function withHalvesReplaced(
  value: unknown,
): Effect.Effect<unknown, CanonicalError> {
  return Effect.suspend(() => {
    const result = replaced(value, '', 1)
    return result instanceof Refused
      ? Effect.fail(
          new CanonicalError({ at: result.at, message: result.message }),
        )
      : Effect.succeed(result)
  })
}

function replaced(value: unknown, at: string, level: number): unknown {
  if (typeof value === 'string') return value.toWellFormed()
  if (Array.isArray(value)) {
    if (level > canonicalLimits.nesting) return new Refused(at, tooDeep)
    const items: Array<unknown> = []
    for (const [index, item] of value.entries()) {
      const inner = replaced(item, `${at}/${index}`, level + 1)
      if (inner instanceof Refused) return inner
      items.push(inner)
    }
    return items
  }
  if (isPlainObject(value)) {
    if (level > canonicalLimits.nesting) return new Refused(at, tooDeep)
    const members = new Map<string, unknown>()
    for (const [name, member] of Object.entries(value)) {
      const mended = name.toWellFormed()
      const place = `${at}/${tokenOf(name)}`
      if (members.has(mended)) {
        return new Refused(
          place,
          'two names of the map are the same name once the halves of character pairs are replaced',
        )
      }
      const inner = replaced(member, place, level + 1)
      if (inner instanceof Refused) return inner
      members.set(mended, inner)
    }
    return Object.fromEntries(members)
  }
  return value
}

/**
 * The JSON pointer of the first number, in the canonical order, that is not
 * the same in every language: a number that is not finite, or an integer
 * above 2^53 − 1 in size. Nothing when the value has none. It does not look
 * below the level at which the canonical form refuses the value.
 */
export function unsafeNumberAt(value: unknown): string | undefined {
  return unsafeAt(value, '', 1)
}

function unsafeAt(
  value: unknown,
  at: string,
  level: number,
): string | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? undefined
      : at
  }
  if (level > canonicalLimits.nesting) return undefined
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = unsafeAt(item, `${at}/${index}`, level + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (isPlainObject(value)) {
    for (const name of Object.keys(value).sort(byCodeUnit)) {
      const member = (value as Record<string, unknown>)[name]
      const found = unsafeAt(member, `${at}/${tokenOf(name)}`, level + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Where a value holds a zero character. */
export interface ZeroCharacter {
  /** The JSON pointer of the text, or of the map when a name holds it. */
  readonly at: string
  /**
   * The keys that lead from the value to that place: the place of an item
   * in its list as a number, and the name of a member as it is. Why beside
   * the pointer: a pointer writes both as a text, so it cannot tell an item
   * of a list from a member whose name is a number.
   */
  readonly keys: ReadonlyArray<string | number>
  /** Whether a name of a map holds it, and not a text. */
  readonly name: boolean
}

/**
 * The place of the first zero character of a value, in the canonical order:
 * the JSON pointer of the text that holds it, or, when a name holds it, the
 * pointer of the map of that name. Why the map: a pointer cannot hold the
 * name as it is, because the database takes no zero character, and the
 * pointer of the map names a place that is there. Nothing when the value
 * has none. It does not look below the level at which the canonical form
 * refuses the value.
 */
export function zeroCharacterAt(value: unknown): ZeroCharacter | undefined {
  return zeroAt(value, '', 1)
}

function zeroAt(
  value: unknown,
  at: string,
  level: number,
): ZeroCharacter | undefined {
  if (typeof value === 'string') {
    return value.includes('\u0000') ? { at, keys: [], name: false } : undefined
  }
  if (level > canonicalLimits.nesting) return undefined
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = zeroAt(item, `${at}/${index}`, level + 1)
      if (found !== undefined) {
        return { ...found, keys: [index, ...found.keys] }
      }
    }
    return undefined
  }
  if (isPlainObject(value)) {
    for (const name of Object.keys(value).sort(byCodeUnit)) {
      if (name.includes('\u0000')) return { at, keys: [], name: true }
      const member = (value as Record<string, unknown>)[name]
      const found = zeroAt(member, `${at}/${tokenOf(name)}`, level + 1)
      if (found !== undefined) return { ...found, keys: [name, ...found.keys] }
    }
  }
  return undefined
}

/**
 * Whether the canonical form of the value is surely longer than `limit`
 * bytes in UTF-8, worked out without the form. It counts what the form holds
 * at least and stops once the count passes the limit, so it copies nothing
 * of the value. The count is the size of the form where no string and no
 * name needs an escape, and it is smaller where one does: a form can be up
 * to six times as long as its count. It counts nothing below the level at
 * which the canonical form refuses the value.
 *
 * Why: the form of a value of any size is a second copy of it. Code that
 * takes a value from outside asks this first and builds the form only of a
 * value that is not too large.
 */
export function canonicalExceeds(value: unknown, limit: number): boolean {
  return countedTo(value, limit, 0, 1) > limit
}

// The bytes of a string in UTF-8, or its length when that alone passes
// `room`. Why the length: every UTF-16 code unit is at least one byte, so a
// string of any size is judged without a read of it.
function atLeastBytes(text: string, room: number): number {
  return text.length > room ? text.length : Buffer.byteLength(text, 'utf8')
}

// The count with at least the bytes of the form of the value added. It goes
// no further once the count has passed the limit.
function countedTo(
  value: unknown,
  limit: number,
  count: number,
  level: number,
): number {
  switch (typeof value) {
    case 'boolean':
      return count + (value ? 4 : 5)
    case 'number':
      return Number.isFinite(value)
        ? count + JSON.stringify(value).length
        : count
    case 'string':
      return count + 2 + atLeastBytes(value, limit - count)
    case 'object': {
      if (value === null) return count + 4
      if (level > canonicalLimits.nesting) return count
      // The two brackets or braces.
      let total = count + 2
      if (Array.isArray(value)) {
        // Why by index: an array with holes has a length and no items, and
        // each place still counts its comma, so the walk ends at the limit.
        for (let index = 0; index < value.length; index++) {
          if (total > limit) return total
          total = countedTo(
            value[index],
            limit,
            total + (index > 0 ? 1 : 0),
            level + 1,
          )
        }
        return total
      }
      if (!isPlainObject(value)) return count
      let members = 0
      for (const name of Object.keys(value)) {
        const member = (value as Record<string, unknown>)[name]
        if (member === undefined) continue
        if (total > limit) return total
        // The comma before the member, the quotes of its name and the colon.
        const before = (members > 0 ? 1 : 0) + 3
        members += 1
        total = countedTo(
          member,
          limit,
          total + before + atLeastBytes(name, limit - total),
          level + 1,
        )
      }
      return total
    }
    default:
      return count
  }
}

// Why the plain comparison: it compares strings by UTF-16 code unit.
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

interface Refusal {
  readonly at: string
  readonly message: string
}

// A refusal of a walk that gives a value back, which could be any value.
class Refused implements Refusal {
  readonly at: string
  readonly message: string
  constructor(at: string, message: string) {
    this.at = at
    this.message = message
  }
}

/** The message of a refusal of a value that nests too deep. */
export const tooDeep = `the value nests maps and lists more than ${canonicalLimits.nesting} deep`

function written(value: unknown, at: string, level: number): string | Refusal {
  switch (typeof value) {
    case 'boolean':
      return JSON.stringify(value)
    case 'number':
      return Number.isFinite(value)
        ? JSON.stringify(value)
        : { at, message: `the number ${value} is not finite` }
    case 'string':
      return value.isWellFormed()
        ? JSON.stringify(value)
        : { at, message: 'the string holds half of a character pair' }
    case 'bigint':
      return { at, message: 'a bigint has no canonical form' }
    case 'object': {
      if (value === null) return 'null'
      if (level > canonicalLimits.nesting) return { at, message: tooDeep }
      if (Array.isArray(value)) {
        const items: Array<string> = []
        for (const [index, item] of value.entries()) {
          const inner = written(item, `${at}/${index}`, level + 1)
          if (typeof inner !== 'string') return inner
          items.push(inner)
        }
        return `[${items.join(',')}]`
      }
      if (!isPlainObject(value)) {
        return { at, message: 'only a plain object has a canonical form' }
      }
      const members: Array<string> = []
      for (const name of Object.keys(value).sort(byCodeUnit)) {
        const member = (value as Record<string, unknown>)[name]
        if (member === undefined) continue
        const place = `${at}/${tokenOf(name)}`
        if (!name.isWellFormed()) {
          return {
            at: place,
            message: 'the name holds half of a character pair',
          }
        }
        const inner = written(member, place, level + 1)
        if (typeof inner !== 'string') return inner
        members.push(`${JSON.stringify(name)}:${inner}`)
      }
      return `{${members.join(',')}}`
    }
    default:
      return { at, message: `JSON has no ${typeof value}` }
  }
}

// A name as one token of a JSON pointer (RFC 6901), with U+FFFD in the
// place of each half of a character pair and of each zero character. Why:
// a pointer is written as JSON and stored with the fault that it names,
// and the database holds no zero character.
export function tokenOf(name: string): string {
  return name
    .toWellFormed()
    .replaceAll('\u0000', '\ufffd')
    .replaceAll('~', '~0')
    .replaceAll('/', '~1')
}
