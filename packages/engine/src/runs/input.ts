// The function that declares a call of a runner (see Text that cannot be
// stored in docs/design/implementation.md#states-and-events).

import { Schema } from 'effect'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import { kindOfCaller, pointerOf, Text } from '../store/input.ts'
import { RunnerInputError } from './errors.ts'

/** The bytes the runner read for a tool call or a declared file. */
export const ReadFile = Schema.Struct({ digest: Text, size: Schema.Number })
export type ReadFile = typeof ReadFile.Type

export const validFile = ({ digest, size }: ReadFile) =>
  /^[0-9a-f]{64}$/u.test(digest) && Number.isSafeInteger(size) && size >= 0

type RunnerInput = RunnerInputError['input']

// The members of an input of a runner that are refused nowhere by a name of
// their own. None of them is a text.
type Unrefused = 'attempt' | 'attempts' | 'activeMs' | 'pending' | 'evidence'

// The members of a tool call that its way in judges itself as they are
// given. Why: a name of a tool is compared with the names of the tools and
// not stored, and the arguments are decoded by the tool that they are for.
// Both are answered behind the fence of the attempt.
type Judged = 'tool' | 'arguments'

// What a message calls an input that it refuses, where `the <input>` does
// not say it.
const words: Partial<Record<RunnerInput, string>> = {
  runner: 'the id of the runner',
  providers: 'a provider',
  harnesses: 'a type or a version of a harness',
  subAgents: 'a harness type qualified for delegation',
  key: 'the key of a batch',
  id: 'the id of a tool call',
  file: 'the digest of a file',
  outcome: 'the path or digest of a declared file',
}

/**
 * Declares a call of a runner. A `Text` with a zero character is refused
 * with `RunnerInputError`, and `input` is the name of its member. An event
 * of a batch is refused by its place, and its payload with the path of the
 * text. A `Name` with a zero character is answered with `NotFoundError`.
 */
export const runnerInput = kindOfCaller<
  RunnerInput,
  Unrefused,
  RunnerInputError,
  Judged
>({
  isInput: Schema.is(RunnerInputError.fields.input),
  refuse: (input, fault) => {
    const [, place, member, ...inner] = fault.path
    if (input === 'events' && typeof place === 'number') {
      return new RunnerInputError({
        input,
        event: place,
        message:
          member === 'payload'
            ? `in the payload of the event ${place}, ${zeroHolder(fault)} at ${pointerOf(inner)} ${zeroRefused}`
            : `the ${String(member)} of the event ${place} ${zeroRefused}`,
      })
    }
    return new RunnerInputError({
      input,
      message: `${words[input] ?? `the ${input}`} ${zeroRefused}`,
    })
  },
})
