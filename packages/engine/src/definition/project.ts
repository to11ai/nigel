import { Effect, Schema } from 'effect'
import { DurationText } from './duration.ts'
import { laterPlaces } from './later.ts'
import { Stage } from './stage.ts'
import { Budget, listOf, Text } from './values.ts'

// `project.yaml`.
export const ProjectFile = Schema.Struct({
  schema: Schema.Literal('v0'),
  name: Text,
  description: Schema.optionalKey(Text),
  // The budget of one task.
  budget: Budget,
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
}).annotate({ place: 'the project file', ...laterPlaces('project') })
export type Project = typeof ProjectFile.Type
