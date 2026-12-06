import { Schema } from 'effect'
import { DurationText } from './duration.ts'
import { laterPlaces } from './later.ts'
import { listOf, mapOf, Text } from './values.ts'

// `environments/<name>.yaml`.
export const EnvironmentFile = Schema.Struct({
  // The sandbox provider.
  sandbox: Text,
  image: Schema.optionalKey(Text),
  // Secrets that reach the commands of `setup` only.
  secrets: listOf(Text),
  // Commands that prepare what does not depend on the task.
  setup: listOf(Text),
  // Commands that run at the start of every run.
  start: listOf(Text),
  env: mapOf(Text),
  // How long a session stays open after a question. Without it the default
  // of the provider holds.
  warm: Schema.optionalKey(DurationText),
}).annotate({
  place: 'an environment file',
  ...laterPlaces('environmentFile'),
})
export type Environment = typeof EnvironmentFile.Type
