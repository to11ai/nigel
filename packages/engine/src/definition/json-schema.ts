import { JsonSchema, Schema } from 'effect'
import { AgentFile } from './agent.ts'
import { WrittenCaseFile } from './cases.ts'
import { EnvironmentFile } from './environment.ts'
import { ProjectFile } from './project.ts'
import { SignalFile } from './signal.ts'
import {
  DocumentArtifact,
  FileArtifact,
  UrlArtifact,
  WrittenAgentStage,
  WrittenApprovalStage,
  WrittenLoopStage,
  WrittenRunStage,
  WrittenSignalStage,
} from './stage.ts'

// Options that refuse an unknown key in every map, as the reader does.
const options = { onExcessProperty: 'error' } as const

// The maps whose kind one of their keys names. The reader decodes them from
// any map and chooses the kind afterwards, so the schema that it generates
// for them names no key. The published schema shows each kind with its keys
// in their place, under the identifier that the reader's schema carries.
const kinds: Readonly<Record<string, Schema.Top>> = {
  Stage: Schema.Union([
    WrittenAgentStage,
    WrittenRunStage,
    WrittenApprovalStage,
    WrittenSignalStage,
    WrittenLoopStage,
  ]),
  Artifact: Schema.Union([UrlArtifact, DocumentArtifact, FileArtifact]),
}

// The JSON Schema of a file type, as an editor reads it, in the dialect
// 2020-12. Why no `$id`: it needs an address that does not move.
function published(schema: Schema.Top): JsonSchema.JsonSchema {
  const document = Schema.toJsonSchemaDocument(schema, options)
  const definitions: Record<string, JsonSchema.JsonSchema> = {
    ...document.definitions,
  }
  // A kind can name another (an agent stage names artifacts) or itself (a
  // loop holds stages), so the kinds are added until none is missing.
  let missing = Object.keys(definitions).filter(
    (name) => kinds[name] !== undefined,
  )
  const done = new Set<string>()
  while (missing.length > 0) {
    for (const name of missing) {
      const kind = Schema.toJsonSchemaDocument(
        kinds[name] as Schema.Top,
        options,
      )
      for (const [inner, definition] of Object.entries(kind.definitions)) {
        if (!(inner in definitions)) definitions[inner] = definition
      }
      definitions[name] = kind.schema
      done.add(name)
    }
    missing = Object.keys(definitions).filter(
      (name) => kinds[name] !== undefined && !done.has(name),
    )
  }
  return {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...document.schema,
    ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
  }
}

// The JSON Schemas of the files of a definition, generated from the schemas
// that read them. The files under `schemas/v1` hold the same text.
export const publishedSchemas = {
  project: published(ProjectFile),
  agent: published(AgentFile),
  environment: published(EnvironmentFile),
  signal: published(SignalFile),
  case: published(WrittenCaseFile),
}
