import { Schema } from 'effect'
import { laterPlaces } from './later.ts'
import { mapOf, Text } from './values.ts'

// `signals/<name>.yaml`: an event of a connector that starts a task.
export const SignalFile = Schema.Struct({
  connector: Text,
  event: Text,
  // The values that each field of the event may have.
  filter: mapOf(Schema.Array(Text)),
  // The stage that the task starts at. Without it the task starts at the
  // start of the process.
  start: Schema.optionalKey(Text),
}).annotate({ place: 'a signal file', ...laterPlaces('signalFile') })
export type Signal = typeof SignalFile.Type
