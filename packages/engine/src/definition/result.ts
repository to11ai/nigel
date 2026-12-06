import { Context, Effect, Schema, SchemaGetter, SchemaIssue } from 'effect'
import { JsonSchemaObject, Text } from './values.ts'

// The schemas of the files under `schemas/`, by the name of their file, for
// the parsing of one definition.
export class ResultSchemas extends Context.Service<
  ResultSchemas,
  Readonly<Record<string, typeof JsonSchemaObject.Type>>
>()('@nigel/engine/definition/ResultSchemas') {}

// The name of a file under `schemas/`, decoded to the schema that it holds.
const SchemaName = Text.pipe(
  Schema.decodeTo(JsonSchemaObject, {
    decode: SchemaGetter.transformEffect((name: string) =>
      Effect.gen(function* () {
        const schema = (yield* ResultSchemas)[name]
        if (schema !== undefined) return schema
        return yield* Effect.fail(
          new SchemaIssue.InvalidValue(
            {
              code: 'unknown_schema',
              message: `no file schemas/${name}.yaml holds a schema of this name`,
            },
            name,
          ),
        )
      }),
    ),
    encode: SchemaGetter.forbidden(
      () => 'a schema is not written back as the name of its file',
    ),
  }),
)

// The result of a stage: a JSON Schema written in place, or the name of a
// file under `schemas/`, so that several stages share one schema.
export const StageResult = Schema.Union([JsonSchemaObject, SchemaName])
