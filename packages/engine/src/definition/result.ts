import {
  Context,
  Effect,
  JsonSchema,
  Layer,
  Schema,
  SchemaGetter,
  SchemaIssue,
} from 'effect'
import { JsonSchemaObject, Text } from './values.ts'

// The schemas of the files under `schemas/`, by the name of their file, for
// the parsing of one definition. A file that could not be read is nothing.
// Why a Map: a name that an author writes, such as `constructor`, finds
// nothing that the map does not hold.
export class ResultSchemas extends Context.Service<
  ResultSchemas,
  ReadonlyMap<string, typeof JsonSchemaObject.Type | undefined>
>()('@nigel/engine/definition/ResultSchemas') {
  // Why no function that makes it: the service is a plain map, and nothing
  // is acquired that would have to be released.
  static readonly layer = (schemas: ResultSchemas['Service']) =>
    Layer.succeed(ResultSchemas, schemas)
}

// The JSON Schema of a result, in the dialect 2020-12. A schema without
// `$schema` is read as 2020-12.
export const ResultSchema = JsonSchemaObject.pipe(
  Schema.decodeTo(JsonSchemaObject, {
    decode: SchemaGetter.transformEffect(
      (schema: typeof JsonSchemaObject.Type) =>
        schema.$schema === undefined ||
        schema.$schema === JsonSchema.META_SCHEMA_URI_DRAFT_2020_12
          ? Effect.succeed(schema)
          : Effect.fail(
              new SchemaIssue.Pointer(
                ['$schema'],
                new SchemaIssue.InvalidValue(
                  {
                    code: 'schema_dialect',
                    message:
                      'a schema of a definition is written in the dialect 2020-12 of JSON Schema',
                  },
                  schema.$schema,
                ),
              ),
            ),
    ),
    encode: SchemaGetter.passthrough(),
  }),
)

// The name of a file under `schemas/`, decoded to the schema that it holds.
const SchemaName = Text.pipe(
  Schema.decodeTo(JsonSchemaObject, {
    decode: SchemaGetter.transformEffect((name: string) =>
      Effect.gen(function* () {
        const schemas = yield* ResultSchemas
        const schema = schemas.get(name)
        if (schema !== undefined) return schema
        // The file is there and could not be read. Its own problem says why,
        // so the result is not read, and no second problem is given.
        if (schemas.has(name)) {
          return yield* Effect.fail(
            new SchemaIssue.InvalidValue({ repeats: true }, name),
          )
        }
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
export const StageResult = Schema.Union([ResultSchema, SchemaName])
