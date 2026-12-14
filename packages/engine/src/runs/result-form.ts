import { Effect } from 'effect'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import {
  canonical,
  unsafeNumberAt,
  zeroCharacterAt,
} from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'

// What the canonical form of the result as a member adds around the result.
const wrapper = '{"result":}'

/** A part of a result that does not fit: its JSON pointer and a message. */
export interface ResultError {
  readonly path: string
  readonly message: string
}

/**
 * What does not fit in the form of a result, in the order of the checks:
 * the canonical form takes it, it is at most the bytes of one result, it
 * holds no zero character, and it holds only numbers that every language
 * reads alike. It gives the first fault alone. The path of a name with a
 * zero character is the path of its map, and the path of another fault
 * holds U+FFFD in the place of such a character, so every path can be
 * stored.
 * `pushes` says who pushes a file that holds a long text, such
 * as `the command pushes`.
 */
export const formErrors = Effect.fnUntraced(function* (
  result: unknown,
  pushes: string,
) {
  // Why the result as a member: `run.ended` holds it one level down, and
  // the canonical form of that payload must take it.
  const form = yield* Effect.result(canonical({ result }))
  if (form._tag === 'Failure') {
    return [
      {
        path: form.failure.at.slice('/result'.length) || '/',
        message: form.failure.message,
      },
    ] satisfies ReadonlyArray<ResultError>
  }
  const limit = defaults.run.resultBytes
  const size = Buffer.byteLength(form.success, 'utf8') - wrapper.length
  if (size > limit) {
    return [
      {
        path: '/',
        message: `the result is larger than ${limit / 1024} KB; put a long text into a file that ${pushes}`,
      },
    ]
  }
  const zero = zeroCharacterAt(result)
  if (zero !== undefined) {
    return [
      {
        path: zero.at || '/',
        message: `${zeroHolder(zero)} ${zeroRefused}`,
      },
    ]
  }
  const unsafe = unsafeNumberAt(result)
  if (unsafe !== undefined) {
    return [
      {
        path: unsafe || '/',
        message:
          'the number is not the same in every language; write it as text',
      },
    ]
  }
  return []
})
