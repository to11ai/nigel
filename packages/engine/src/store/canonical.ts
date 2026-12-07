// The canonical form of RFC 8785, which the hashes of an event are worked out
// from (see "How an event is hashed" in docs/design/implementation.md).

import { Effect, Schema } from 'effect'

/**
 * A value that the canonical form refuses: a number that is not finite, a
 * `bigint`, a string or a name with half of a character pair, or a value that
 * JSON does not have. `at` is the JSON pointer of that value, with U+FFFD in
 * the place of each half of a character pair.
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
    const result = written(value, '')
    return typeof result === 'string'
      ? Effect.succeed(result)
      : Effect.fail(new CanonicalError(result))
  })
}

/**
 * The value with U+FFFD in the place of each half of a character pair, in
 * every string and every name, so that the canonical form takes it. The
 * runner and the API call it for text that enters there.
 */
export function withHalvesReplaced(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed()
  if (Array.isArray(value)) return value.map(withHalvesReplaced)
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, member]) => [
        name.toWellFormed(),
        withHalvesReplaced(member),
      ]),
    )
  }
  return value
}

/**
 * The JSON pointer of the first number, in the canonical order, that is not
 * the same in every language: a number that is not finite, or an integer
 * above 2^53 − 1 in size. Nothing when the value has none.
 */
export function unsafeNumberAt(value: unknown): string | undefined {
  return unsafeAt(value, '')
}

function unsafeAt(value: unknown, at: string): string | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? undefined
      : at
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = unsafeAt(item, `${at}/${index}`)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (isPlainObject(value)) {
    for (const name of Object.keys(value).sort(byCodeUnit)) {
      const member = (value as Record<string, unknown>)[name]
      const found = unsafeAt(member, `${at}/${tokenOf(name)}`)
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

function written(value: unknown, at: string): string | Refusal {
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
      if (Array.isArray(value)) {
        const items: Array<string> = []
        for (const [index, item] of value.entries()) {
          const inner = written(item, `${at}/${index}`)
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
        const inner = written(member, place)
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
