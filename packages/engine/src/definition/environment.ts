import { Schema } from 'effect'
import { DurationText } from './duration.ts'
import { laterPlaces } from './later.ts'
import { listOf, mapOf, Text } from './values.ts'

// `environments/<name>.yaml`.
export const EnvironmentFile = Schema.Struct({
  // The sandbox provider.
  sandbox: Text.annotate({
    description: 'The sandbox provider, as text, such as docker.',
  }),
  image: Schema.optionalKey(
    Text.annotate({
      description:
        'The image that the sandbox starts from, as text, such as node:24.',
    }),
  ),
  // Secrets that reach the commands of `setup` only.
  secrets: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'The names of the secrets that reach the commands of setup only, as text.',
    }),
  ),
  // Commands that prepare what does not depend on the task.
  setup: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'Commands that prepare what does not depend on the task, each as text that is run as it stands. The result may be reused.',
    }),
  ),
  // Commands that run at the start of every run.
  start: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'Commands that run at the start of every run, each as text that is run as it stands.',
    }),
  ),
  env: mapOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'Variables of every run by name. Each value is text used as it stands, not an expression; quote a number or true.',
    }),
  ),
  // How long a session stays open after a question. Without it the default
  // of the provider holds.
  warm: Schema.optionalKey(
    DurationText.pipe(
      Schema.annotateEncoded({
        description:
          'How long a session stays open after a question, a duration such as 30m. Without it the default of the provider holds.',
      }),
    ),
  ),
}).annotate({
  place: 'an environment file',
  ...laterPlaces('environmentFile'),
})
export type Environment = typeof EnvironmentFile.Type
