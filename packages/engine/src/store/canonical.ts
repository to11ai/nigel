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
 * each half of a character pair.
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

const tooDeep = `the value nests maps and lists more than ${canonicalLimits.nesting} deep`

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

// A name as one token of a JSON pointer (RFC 6901).
function tokenOf(name: string): string {
  return name.toWellFormed().replaceAll('~', '~0').replaceAll('/', '~1')
}
