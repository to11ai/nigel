import { Result } from 'effect'
import { checkTypes, type ExpressionType } from '../expression.ts'
import type { Problem } from '../problem.ts'
import type { CrossCheck } from './check.ts'
import type { ExpressionKey } from './expressions.ts'
import { expressionNames } from './names.ts'

// An expression fits the types that the schemas declare, and the type of the
// whole expression fits its key. Where nothing is known about a value,
// nothing is objected. An expression with a name that got an error of the
// check of names is left out, so no problem only follows from that one.

// What the whole of each key is, as the type that the checker gives and in
// words for a message.
const wanted: Readonly<
  Record<ExpressionKey, readonly [ExpressionType['kind'], string]>
> = {
  when: ['boolean', 'when is true or false'],
  passes: ['boolean', 'passes is true or false'],
  stops: ['boolean', 'stops is true or false'],
  with: ['text', 'a value of with is text'],
  url: ['text', 'the url of an artifact is text'],
  document: ['text', 'the document of an artifact is text'],
}

// The kinds that `string(...)` writes as a text.
const writable: ReadonlyArray<ExpressionType['kind']> = [
  'integer',
  'fraction',
  'boolean',
]

export const types: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []
  for (const { key, path, expression, variables, named } of expressionNames(
    read,
  ).expressions) {
    if (!named) continue
    const problem = {
      level: 'error',
      code: 'type_mismatch',
      file: 'project.yaml',
      path,
    } as const
    const checked = checkTypes(expression, variables)
    if (Result.isFailure(checked)) {
      problems.push({ ...problem, message: checked.failure })
      continue
    }
    const whole = checked.success
    const [kind, words] = wanted[key]
    if (whole.kind === 'unknown' || whole.kind === kind) continue
    const message = `${words}, and this one is ${whole.words}`
    problems.push(
      key === 'with' && writable.includes(whole.kind)
        ? {
            ...problem,
            message,
            hint: 'A value of with becomes a variable of the run, which is text: write string(...) around a whole number or around true or false, such as string(task.visits.plan).',
          }
        : { ...problem, message },
    )
  }
  return problems
}
