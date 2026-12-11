// The function that declares the arguments of an engine tool (see Text that
// cannot be stored in docs/design/implementation.md#states-and-events).

import { Effect, Result, type Schema } from 'effect'
import { zeroRefused } from '../definition/words.ts'
import { decodeInput } from '../store/input.ts'
import type { TaskContext } from '../store/with-task.ts'
import type { ToolOutcome, ToolRun } from './tools.ts'

// An argument as a reply names it: `key`, or `questions[1].text`. A name
// of a map is written with U+FFFD in the place of each zero character and
// of each half of a character pair. Why: a model wrote the name, and a
// reply is text that is shown and can be kept.
const argumentOf = (path: ReadonlyArray<PropertyKey>): string =>
  path
    .map((key, index) =>
      typeof key === 'number'
        ? `[${key}]`
        : `${index === 0 ? '' : '.'}${String(key).toWellFormed().replaceAll('\u0000', '\ufffd')}`,
    )
    .join('')

const refused = (message: string): ToolOutcome => ({
  reply: { ok: false, fault: 'arguments', message },
  appended: false,
})

/**
 * Declares an engine tool by the schema of its arguments, which come from a
 * model. The tool decodes them before its body runs. An argument with a
 * zero character gets the reply with the fault `arguments`, which names the
 * argument. Arguments of another shape, a member that the schema does not
 * have among them, get the reply with `sentence`, which says what the tool
 * takes. Neither appends anything.
 */
export const toolArguments = <F extends Schema.Struct.Fields, E, R>(
  schema: Schema.Struct<F>,
  sentence: string,
  body: (
    context: TaskContext,
    run: ToolRun,
    args: Schema.Struct<F>['Type'],
  ) => Effect.Effect<ToolOutcome, E, R>,
) =>
  Object.assign(
    (
      context: TaskContext,
      run: ToolRun,
      args: unknown,
    ): Effect.Effect<ToolOutcome, E, R> =>
      Effect.suspend(() =>
        Result.match(
          decodeInput(
            schema as unknown as Schema.Codec<Schema.Struct<F>['Type']>,
            args,
            'exact',
          ),
          {
            onSuccess: (decoded) => body(context, run, decoded),
            onFailure: (fault) =>
              Effect.succeed(
                refused(
                  fault.kind === 'shape'
                    ? sentence
                    : `The argument ${argumentOf(fault.path)} ${zeroRefused}. Send the call again without that character.`,
                ),
              ),
          },
        ),
      ),
    { input: schema },
  )
