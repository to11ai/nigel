import { Effect, Schema } from 'effect'
import { DurationText } from './duration.ts'
import { Stage } from './stage.ts'
import { listOf, Text } from './values.ts'

// `project.yaml`.
export const ProjectFile = Schema.Struct({
  schema: Schema.Literal('v0'),
  name: Text,
  description: Schema.optionalKey(Text),
  // The budget of one task.
  budget: Schema.Struct({
    tokens: Schema.optionalKey(Schema.Int),
    duration: Schema.optionalKey(DurationText),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  retention: Schema.Struct({
    stream: Schema.optionalKey(DurationText),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  boards: listOf(
    Schema.Struct({ connector: Text, channel: Schema.optionalKey(Text) }),
  ),
  process: Schema.Struct({
    start: Text,
    stages: Schema.Record(Text, Stage),
  }),
})
export type Project = typeof ProjectFile.Type
