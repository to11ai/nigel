import { Effect, Schema } from 'effect'
import { DurationText } from './duration.ts'
import { laterPlaces, severalStarts } from './later.ts'
import { Stage } from './stage.ts'
import { Budget, listOf, Text } from './values.ts'

// `project.yaml`.
export const ProjectFile = Schema.Struct({
  schema: Schema.Literal('v1').annotate({
    description: 'The version of the definition language. Write v1.',
  }),
  name: Text.annotate({
    description:
      'The name of the project, as text: lower-case letters, digits and "-", such as acme-api.',
  }),
  description: Schema.optionalKey(
    Text.annotate({
      description: 'Text that says what the project is for. A board shows it.',
    }),
  ),
  // The budget of one task.
  budget: Budget.pipe(
    Schema.annotateEncoded({
      description: 'The budget of one task: its tokens and its time.',
    }),
  ),
  retention: Schema.Struct({
    stream: Schema.optionalKey(
      DurationText.pipe(
        Schema.annotateEncoded({
          description:
            'How long the stream events and the raw transcripts of a task that has ended are kept, a duration such as 90d. Without it they are kept.',
        }),
      ),
    ),
  }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
    Schema.annotateEncoded({
      description: 'How long the records of a task are kept.',
    }),
  ),
  boards: listOf(
    Schema.Struct({
      connector: Text.annotate({
        description:
          'The name of the connector of the board, as text, such as slack.',
      }),
      channel: Schema.optionalKey(
        Text.annotate({
          description:
            'The channel of the board where the threads of tasks appear, as text.',
        }),
      ),
    }),
  ).pipe(
    Schema.annotateEncoded({
      description:
        'The boards outside nigel where people see tasks, answer and approve.',
    }),
  ),
  process: Schema.Struct({
    start: Text.annotate({
      description:
        'The name of the stage that a task starts at when its signal names none.',
      ...severalStarts,
    }),
    stages: Schema.Record(Text, Stage).annotate({
      description:
        'The stages of the process by name. A name is made of letters, digits and "_" and starts with a letter, because an expression reads task.results.<stage>.',
    }),
  }).annotate({
    description: 'The process: a graph of stages, and the stage it starts at.',
  }),
}).annotate({ place: 'the project file', ...laterPlaces('project') })
export type Project = typeof ProjectFile.Type
