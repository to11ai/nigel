// The function that declares a change or a read of an owner (see Text that
// cannot be stored in docs/design/implementation.md#states-and-events).

import { Schema } from 'effect'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import { kindOfCaller, pointerOf } from '../store/input.ts'
import { TaskRefusedError } from './errors.ts'

type OwnerInput = TaskRefusedError['input']

// The members of an input of an owner that are refused nowhere. None of
// them is a text.
type Unrefused =
  | 'writer'
  | 'board'
  | 'shown'
  | 'decision'
  | 'durationMs'
  | 'attempt'

// What a message calls an input that it refuses, where `the <input>` does
// not say it.
const words: Partial<Record<OwnerInput, string>> = {
  actor: 'the id or the name of the actor',
  labels: 'a label',
  needs: 'a need',
}

/**
 * Declares a change or a read of an owner. A `Text` with a zero character
 * is refused with `TaskRefusedError`, and `input` is the name of its member.
 * A payload is refused with the path of the text, and a result like one
 * that does not fit, with the path among its errors. A `Name` with a zero
 * character is answered with `NotFoundError`.
 */
export const ownerInput = kindOfCaller<OwnerInput, Unrefused, TaskRefusedError>(
  {
    isInput: Schema.is(TaskRefusedError.fields.input),
    refuse: (input, fault) => {
      const at = pointerOf(fault.path.slice(1))
      if (input === 'result') {
        const message = `${zeroHolder(fault)} ${zeroRefused}`
        return new TaskRefusedError({
          input,
          message: `the result does not fit: ${message}`,
          errors: [{ path: at, message }],
        })
      }
      return new TaskRefusedError({
        input,
        message:
          input === 'payload'
            ? `${zeroHolder(fault)} at ${at} ${zeroRefused}`
            : `${words[input] ?? `the ${input}`} ${zeroRefused}`,
      })
    },
  },
)
