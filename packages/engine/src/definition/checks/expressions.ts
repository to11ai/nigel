import { Result } from 'effect'
import {
  type ExpressionFault,
  type ParsedExpression,
  parseExpression,
} from '../expression.ts'
import type { Partly, ReadDefinition } from '../parse.ts'
import { type Problem, pointer, segmentsOf, withHint } from '../problem.ts'
import type { CrossCheck } from './check.ts'
import { everyStage, type ReadStage } from './stages.ts'

// The keys that hold an expression. A value of `with` is `with`.
export type ExpressionKey =
  | 'when'
  | 'passes'
  | 'stops'
  | 'with'
  | 'url'
  | 'document'

// One expression of the definition as it was read, with its place and what
// parsing it found.
export interface ReadExpression {
  readonly stage: ReadStage
  readonly key: ExpressionKey
  // The JSON pointer of the expression in project.yaml.
  readonly path: string
  readonly parsed: Result.Result<ParsedExpression, ExpressionFault>
}

// Every expression of the process that was read, stage by stage, in the order
// of the keys of a stage. An expression that was not read is left out.
export function everyExpression(
  read: ReadDefinition,
): ReadonlyArray<ReadExpression> {
  const found: Array<ReadExpression> = []
  for (const stage of everyStage(read.project)) {
    const keys: Partly<Readonly<Record<string, unknown>>> = stage.stage
    const add = (
      key: ExpressionKey,
      at: ReadonlyArray<string>,
      text: unknown,
    ) => {
      if (typeof text !== 'string') return
      const path = pointer([...segmentsOf(stage.path), ...at])
      found.push({ stage, key, path, parsed: parseExpression(text) })
    }
    add('when', ['when'], keys.when)
    add('passes', ['passes'], keys.passes)
    add('stops', ['stops'], keys.stops)
    for (const [name, text] of Object.entries(record(keys.with))) {
      add('with', ['with', name], text)
    }
    const artifacts = Array.isArray(keys.artifacts) ? keys.artifacts : []
    for (const [index, artifact] of artifacts.entries()) {
      const at = ['artifacts', String(index)]
      add('url', [...at, 'url'], record(artifact).url)
      add('document', [...at, 'document'], record(artifact).document)
    }
  }
  return found
}

// Each expression parses and keeps its limits on size and depth. One that
// does not is an error at its key, with the message of the parser.
export const expressions: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []
  for (const { path, parsed } of everyExpression(read)) {
    if (Result.isSuccess(parsed)) continue
    problems.push(
      withHint(
        {
          level: 'error',
          code: 'expression',
          file: 'project.yaml',
          path,
          message: parsed.failure.message,
        },
        parsed.failure.hint,
      ),
    )
  }
  return problems
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
