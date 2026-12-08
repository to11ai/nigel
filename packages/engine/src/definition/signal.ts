import { Schema } from 'effect'
import { laterPlaces, severalStarts } from './later.ts'
import { mapOf, Text } from './values.ts'

// `signals/<name>.yaml`: an event of a connector that starts a task.
export const SignalFile = Schema.Struct({
  connector: Text.annotate({
    description: 'The name of the connector that sends the event, as text.',
  }),
  event: Text.annotate({
    description: 'The name of the event that starts a task, as text.',
  }),
  // The values that each field of the event may have.
  filter: mapOf(Schema.Array(Text)).pipe(
    Schema.annotateEncoded({
      description:
        'The values that each field of the event may have, each a list of text.',
    }),
  ),
  // The stage that the task starts at. Without it the task starts at the
  // start of the process.
  start: Schema.optionalKey(
    Text.annotate({
      description:
        'The name of the stage that the task starts at, as text. Without it the task starts at the start of the process.',
      ...severalStarts,
    }),
  ),
}).annotate({ place: 'a signal file', ...laterPlaces('signalFile') })
export type Signal = typeof SignalFile.Type
