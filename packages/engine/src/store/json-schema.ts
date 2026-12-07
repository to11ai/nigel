import { JsonSchema, Schema } from 'effect'
import { eventTypes } from './event-types.ts'

// The JSON Schema of a payload, as a client in another language reads it, in
// the dialect 2020-12. It refuses an unknown member, as `append` does. Why no
// `$id`: it needs an address that does not move.
function published(schema: Schema.Top): JsonSchema.JsonSchema {
  const document = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: 'error',
  })
  return {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...document.schema,
    ...(Object.keys(document.definitions).length > 0
      ? { $defs: document.definitions }
      : {}),
  }
}

/**
 * The JSON Schemas of the payloads of the registered event types, generated
 * from their schemas, under the name of their file: `<type>.v<version>.json`.
 * The files under `schemas/events` hold the same text.
 */
export const publishedPayloadSchemas: Readonly<
  Record<string, JsonSchema.JsonSchema>
> = Object.fromEntries(
  Object.entries(eventTypes).map(([type, entry]) => [
    `${type}.v${entry.v}.json`,
    published(entry.payload),
  ]),
)
