import { Effect, Schema, SchemaGetter } from 'effect'
import { DurationText, durationText } from './duration.ts'
import type { UnexpectedKeyProblem } from './issues.ts'
import {
  agentApproves,
  laterKinds,
  laterPlaces,
  severalEvents,
} from './later.ts'
import { definitionLimits } from './limits.ts'
import { type ResultSchemas, StageResult } from './result.ts'
import { Expression, kindByKey, listOf, mapOf, Needs, Text } from './values.ts'
import { didYouMean, listed, quoted } from './words.ts'

// The keys that every stage may have.
const common = {
  description: Schema.optionalKey(
    Text.annotate({
      description:
        'Text that says what the stage is for. A person at a gate reads it.',
    }),
  ),
  needs: Needs.pipe(
    Schema.annotateEncoded({
      description:
        'The name of a stage, or a list of names, that this stage waits for. Each name is text, not an expression.',
    }),
  ),
  when: Schema.optionalKey(
    Expression.annotate({
      description:
        'An expression: when it is false, the stage is skipped, such as task.visits.implement < 3. Quote it when it starts with "!".',
    }),
  ),
}

// The keys that say whether a stage passed.
const outcome = {
  passes: Schema.optionalKey(
    Expression.annotate({
      description:
        'An expression over result that must be true for the stage to pass, such as result.payload.merged. Quote it when it starts with "!".',
    }),
  ),
  stops: Schema.optionalKey(
    Expression.annotate({
      description:
        'An expression over result, read before passes: when it is true, the task needs a decision of a person. Quote it when it starts with "!".',
    }),
  ),
}

// The variables of a run: `with` holds expressions and `env` holds text.
const variables = {
  with: mapOf(Expression).pipe(
    Schema.annotateEncoded({
      description:
        'Variables of the run by name. Each value is an expression over the task, such as task.results.plan.plan.',
    }),
  ),
  env: mapOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'Variables of the run by name. Each value is text used as it stands, not an expression; quote a number or true.',
    }),
  ),
}

// The key that parsing adds to say what kind a map is. No author writes it.
const parsedKind = <const Kind extends string>(kind: Kind) =>
  Schema.Literal(kind).annotate({ parsedOnly: true })

// The keys of each kind of artifact as an author writes them.
export const UrlArtifact = Schema.Struct({
  url: Expression.annotate({
    description:
      'An expression that gives the address of the link, such as result.url.',
  }),
  title: Schema.optionalKey(
    Text.annotate({ description: 'The title of the link, as text.' }),
  ),
})

export const DocumentArtifact = Schema.Struct({
  document: Expression.annotate({
    description:
      'An expression that gives the text of the document, such as result.report.',
  }),
  title: Text.annotate({ description: 'The title of the document, as text.' }),
})

export const FileArtifact = Schema.Struct({
  file: Text.annotate({
    description:
      'The path of a file to keep, relative to the workspace, as text.',
  }),
  title: Schema.optionalKey(
    Text.annotate({ description: 'The title of the file, as text.' }),
  ),
})

const artifactKinds = ['url', 'document', 'file'] as const
const ArtifactKinds = Schema.Union([
  Schema.Struct({ kind: parsedKind('url'), ...UrlArtifact.fields }).annotate({
    place: 'an artifact',
  }),
  Schema.Struct({
    kind: parsedKind('document'),
    ...DocumentArtifact.fields,
  }).annotate({ place: 'an artifact' }),
  Schema.Struct({ kind: parsedKind('file'), ...FileArtifact.fields }).annotate({
    place: 'an artifact',
  }),
])

// What a map that one key must say the kind of is told when it has none of
// these keys, or more than one. A key that is near one of them was meant.
function noKind(article: string, noun: string, keys: ReadonlyArray<string>) {
  const what = `${article} ${noun}`
  const list = listed(keys, 'and')
  return (present: ReadonlyArray<string>, written: ReadonlyArray<string>) => {
    if (present.length > 1) {
      const named = listed(present.map(quoted), 'and')
      return {
        message: `${what} has only one of the keys ${list}, and this one has ${named}`,
      }
    }
    const message = `${what} needs one of the keys ${list}, which says what kind of ${noun} it is`
    for (const key of written) {
      const hint = didYouMean(key, keys)
      if (hint !== undefined) return { message, hint }
    }
    return { message }
  }
}

// The identifier names the published form of an artifact (see json-schema.ts).
export const Artifact = Schema.Record(Schema.String, Schema.Unknown)
  .annotate({ identifier: 'Artifact' })
  .pipe(
    Schema.decodeTo(
      ArtifactKinds,
      kindByKey<typeof ArtifactKinds.Encoded>(
        ArtifactKinds,
        artifactKinds,
        noKind('an', 'artifact', artifactKinds),
      ),
    ),
  )
export type Artifact = typeof Artifact.Type

const fileSelector = Schema.Union([
  Text,
  Schema.Struct({
    path: Text.annotate({
      description: 'A task path or pattern, such as clips/*.mp4.',
    }),
    optional: Schema.Boolean.annotate({
      description: 'Allow no match. Every matching file is still selected.',
    }),
  }),
])
const selectorLimit = Schema.isMaxLength(definitionLimits.fileSelectors, {
  code: 'limit',
  message: `A stage can name at most ${definitionLimits.fileSelectors} file selectors.`,
})

// The inputs and outputs of a stage that runs.
const stageFiles = {
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        fileSelector,
        Schema.Struct({
          approved_by: Text.annotate({
            description: 'The approval gate whose exact files to copy.',
          }),
        }),
      ]),
    )
      .check(selectorLimit)
      .annotate({
        description:
          'Task paths to copy. Omit for all visible files or give [] for none. * matches within a component and ** spans directories.',
      }),
  ),
  artifacts: listOf(Artifact).pipe(
    Schema.annotateEncoded({
      description:
        'Artifacts that the stage keeps, each with one of url, document and file.',
    }),
  ),
}

// The time that a gate waits.
const gateTimeout = DurationText.pipe(
  Schema.withDecodingDefaultTypeKey(
    Effect.succeed(definitionLimits.gateTimeout),
  ),
)

// The roles that may answer a gate.
const Who = Schema.Literals(['approver', 'owner'])

// Why a stage name and a field in a subject have this form: an expression
// reads the result as `task.results.<stage>.<field>`.
const stageName = '[A-Za-z][A-Za-z0-9_]*'
export const stageNamePattern = new RegExp(`^${stageName}$`, 'u')
const subjectPattern = new RegExp(
  `^task\\.results\\.(${stageName})(?:\\.([A-Za-z_][A-Za-z0-9_]*))?$`,
  'u',
)

// What an approval asks about: the result of a stage, or one field of it.
// Another form is a problem with its own code, and the pattern stays in the
// published schema.
export const Subject = Schema.String.check(
  Schema.isPattern(subjectPattern, {
    code: 'subject_form',
    message:
      'a subject names a result or one field of it, such as task.results.spec; it is not an expression',
  }),
).pipe(
  Schema.decodeTo(
    Schema.Struct({ stage: Text, field: Schema.optionalKey(Text) }),
    {
      decode: SchemaGetter.transform((subject: string) => {
        const [, stage = '', field] = subjectPattern.exec(subject) ?? []
        return field === undefined ? { stage } : { stage, field }
      }),
      encode: SchemaGetter.transform(
        ({
          stage,
          field,
        }: {
          readonly stage: string
          readonly field?: string
        }) =>
          field === undefined
            ? `task.results.${stage}`
            : `task.results.${stage}.${field}`,
      ),
    },
  ),
)

// The result of an agent stage that declares none: an object without fields.
const noFields = { type: 'object', additionalProperties: false }

// The keys of each kind of stage, as an author writes them. The key that
// names the kind is one of them. The parsed form, with `kind`, is the type
// of the same name without `Written`, such as `AgentStage`.

export const WrittenAgentStage = Schema.Struct({
  ...common,
  agent: Text.annotate({
    description:
      'The name of the agent file under agents/ that runs this stage, as text. This key makes the stage an agent stage.',
  }),
  prompt: Text.annotate({
    description:
      'The instructions of the run, as plain text. No value of the task is pasted into it.',
  }),
  result: StageResult.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(noFields)),
    Schema.annotateEncoded({
      description:
        'The result that the run hands in: a JSON Schema of the dialect 2020-12 written here, or the name of a file under schemas/ as text. Without it the result is an object without fields.',
    }),
  ),
  skills: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'The names of further skills under skills/ that the run gets, as text.',
    }),
  ),
  reads: Schema.optionalKey(
    Schema.Array(Text).annotate({
      description:
        'The stages whose context the agent receives. Omit for ordinary visibility or use [] for no earlier entries. This does not change needs.',
    }),
  ),
  ...variables,
  ...stageFiles,
  ...outcome,
})

const exitCodeMessage =
  'could_not_run is an exit code, a whole number from 1 to 255, such as 75'

export const WrittenRunStage = Schema.Struct({
  ...common,
  run: Text.annotate({
    description:
      'The command that the stage runs, as text that is run as it stands, such as npm test. This key makes the stage an action stage.',
  }),
  environment: Text.annotate({
    description:
      'The name of the environment file under environments/ that the command runs in, as text.',
  }),
  timeout: DurationText.pipe(
    Schema.withDecodingDefaultTypeKey(
      Effect.succeed(definitionLimits.actionTimeout),
    ),
    Schema.annotateEncoded({
      description: `How long the command may run, a duration such as 10m. Without it the command may run ${durationText(definitionLimits.actionTimeout)}.`,
    }),
  ),
  repeatable: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.annotateEncoded({
      description:
        'true when running the command twice does no harm. false when absent.',
    }),
  ),
  secrets: listOf(Text).pipe(
    Schema.annotateEncoded({
      description: 'The names of the secrets that the command gets, as text.',
    }),
  ),
  could_not_run: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt({ message: exitCodeMessage }),
      Schema.isBetween(
        { minimum: 1, maximum: 255 },
        { message: exitCodeMessage },
      ),
    ).annotate({
      description:
        'The exit code, from 1 to 255, that means the command could not run and changed nothing, such as 75.',
    }),
  ),
  result: Schema.optionalKey(
    StageResult.annotate({
      description:
        'The result that the command writes: a JSON Schema of the dialect 2020-12 written here, or the name of a file under schemas/ as text. Without it the stage has no result.',
    }),
  ),
  ...variables,
  ...stageFiles,
  ...outcome,
})

export const WrittenApprovalStage = Schema.Struct({
  ...common,
  approval: Schema.Struct({
    who: Who.annotate({
      description: 'The role of the people who may approve: approver or owner.',
      ...agentApproves,
    }),
    timeout: gateTimeout.pipe(
      Schema.annotateEncoded({
        description: `How long the gate waits, a duration such as 72h. Without it the gate waits ${durationText(definitionLimits.gateTimeout)}.`,
      }),
    ),
    files: Schema.optionalKey(
      Schema.NonEmptyArray(fileSelector).check(selectorLimit).annotate({
        description:
          'Task paths or patterns to approve. Bind at least one matching version when the gate opens.',
      }),
    ),
    subject: Schema.optionalKey(
      Subject.pipe(
        Schema.annotateEncoded({
          description:
            'The result that the approval is about, as task.results.<stage> or task.results.<stage>.<field>. It names a result and is not an expression. Without subject or files the approval is about the result of the one stage that it needs.',
        }),
      ),
    ),
  }).annotate({
    description:
      'A person approves or rejects. This key makes the stage an approval gate.',
    ...laterPlaces('approval'),
  }),
  ...outcome,
})

export const WrittenSignalStage = Schema.Struct({
  ...common,
  signal: Schema.Struct({
    who: Schema.optionalKey(
      Who.annotate({
        description:
          'The role of the people whose signal counts: approver or owner.',
      }),
    ),
    on: Schema.optionalKey(
      Schema.Struct({
        connector: Text.annotate({
          description:
            'The name of the connector that sends the event, as text.',
        }),
        event: Text.annotate({
          description: 'The name of the event, as text.',
        }),
      }).annotate({
        description: 'The one event that the gate waits for.',
        ...severalEvents,
      }),
    ),
    timeout: gateTimeout.pipe(
      Schema.annotateEncoded({
        description: `How long the gate waits, a duration such as 14d. Without it the gate waits ${durationText(definitionLimits.gateTimeout)}.`,
      }),
    ),
  }).annotate({
    description:
      'The stage waits for a signal. This key makes the stage a signal gate.',
    ...laterPlaces('signalGate'),
  }),
  ...outcome,
})

const roundsMessage = 'max is a whole number of 1 or more, such as 3'

export const WrittenLoopStage = Schema.Struct({
  ...common,
  loop: Schema.Struct({
    max: Schema.Number.check(
      Schema.isInt({ message: roundsMessage }),
      Schema.isGreaterThanOrEqualTo(1, { message: roundsMessage }),
    ).pipe(
      Schema.withDecodingDefaultKey(
        Effect.succeed(definitionLimits.loopRounds),
      ),
      Schema.annotateEncoded({
        description: `The most rounds, a whole number of 1 or more. Without it a loop has ${definitionLimits.loopRounds} rounds.`,
      }),
    ),
    stages: Schema.Record(
      Text,
      Schema.suspend((): Schema.Codec<Stage, unknown, ResultSchemas> => Stage),
    ).annotate({
      description:
        'The stages that the loop repeats, by name. A round ends when a stage does not pass.',
    }),
  }).annotate({
    description:
      'Stages that are repeated until every one of them passes in one round. This key makes the stage a loop.',
  }),
})

export const stageKinds = [
  'agent',
  'run',
  'approval',
  'signal',
  'loop',
] as const
type StageKind = (typeof stageKinds)[number]

// The keys of each kind of stage, and the keys of the map under the key that
// names a gate or a loop.
const keysOfKind: Record<StageKind, ReadonlyArray<string>> = {
  agent: Object.keys(WrittenAgentStage.fields),
  run: Object.keys(WrittenRunStage.fields),
  approval: Object.keys(WrittenApprovalStage.fields),
  signal: Object.keys(WrittenSignalStage.fields),
  loop: Object.keys(WrittenLoopStage.fields),
}
const keysUnder: Partial<Record<StageKind, ReadonlyArray<string>>> = {
  approval: Object.keys(WrittenApprovalStage.fields.approval.fields),
  signal: Object.keys(WrittenSignalStage.fields.signal.fields),
  loop: Object.keys(WrittenLoopStage.fields.loop.fields),
}

// What a key says on a stage of one kind when it is a key of another kind,
// or a key of the map under the kind's own key: where the key belongs.
function keysOfOtherKinds(
  kind: StageKind,
): Readonly<Record<string, UnexpectedKeyProblem>> {
  const problems: Record<string, UnexpectedKeyProblem> = {}
  const own = new Set(keysOfKind[kind])
  for (const key of new Set(Object.values(keysOfKind).flat())) {
    if (own.has(key)) continue
    const kinds = stageKinds.filter((other) => keysOfKind[other].includes(key))
    problems[key] = {
      ...(key === 'reads' && { code: 'invalid_reads' }),
      message: `${quoted(key)} is for a stage with ${listed(kinds.map(quoted), 'or')}`,
    }
  }
  for (const key of keysUnder[kind] ?? []) {
    problems[key] = { message: `${quoted(key)} belongs under ${quoted(kind)}` }
  }
  return { ...problems, ...ownWords[kind] }
}

// The keys whose place is said in other words.
const ownWords: Partial<
  Record<StageKind, Readonly<Record<string, UnexpectedKeyProblem>>>
> = {
  agent: {
    timeout: {
      message:
        '"timeout" is for a stage with "run"; an agent\'s time limit is budget.duration in its agent file',
    },
    environment: {
      message:
        '"environment" is for a stage with "run"; an agent names its environment in its agent file',
    },
  },
  loop: Object.fromEntries(
    ['result', 'passes', 'stops'].map((key) => [
      key,
      {
        message: `a loop has no result of its own; put ${quoted(key)} on a stage inside it`,
      },
    ]),
  ),
}

// A parsed stage carries its kind: the key that names it. Each kind names
// itself in the problems of its keys.
const AgentKind = Schema.Struct({
  kind: parsedKind('agent'),
  ...WrittenAgentStage.fields,
}).annotate({
  place: 'an agent stage',
  unexpectedKeys: keysOfOtherKinds('agent'),
  ...laterPlaces('stage', 'agentStage'),
})
const RunKind = Schema.Struct({
  kind: parsedKind('run'),
  ...WrittenRunStage.fields,
}).annotate({
  place: 'an action stage',
  unexpectedKeys: keysOfOtherKinds('run'),
  ...laterPlaces('stage'),
})
const ApprovalKind = Schema.Struct({
  kind: parsedKind('approval'),
  ...WrittenApprovalStage.fields,
}).annotate({
  place: 'an approval gate',
  unexpectedKeys: keysOfOtherKinds('approval'),
  ...laterPlaces('stage'),
})
const SignalKind = Schema.Struct({
  kind: parsedKind('signal'),
  ...WrittenSignalStage.fields,
}).annotate({
  place: 'a signal gate',
  unexpectedKeys: keysOfOtherKinds('signal'),
  ...laterPlaces('stage'),
})
const LoopKind = Schema.Struct({
  kind: parsedKind('loop'),
  ...WrittenLoopStage.fields,
}).annotate({
  place: 'a loop',
  unexpectedKeys: keysOfOtherKinds('loop'),
  ...laterPlaces('stage'),
})

export type AgentStage = typeof AgentKind.Type
export type RunStage = typeof RunKind.Type
export type ApprovalStage = typeof ApprovalKind.Type
export type SignalStage = typeof SignalKind.Type
// An interface, because a loop holds stages.
export interface LoopStage extends Schema.Schema.Type<typeof LoopKind> {}
export type Stage =
  | AgentStage
  | RunStage
  | ApprovalStage
  | SignalStage
  | LoopStage

const Kinds = Schema.Union([
  AgentKind,
  RunKind,
  ApprovalKind,
  SignalKind,
  LoopKind,
])

// A stage of the process, of the kind that its key names. The identifier
// names the published form of a stage (see json-schema.ts).
export const Stage: Schema.Codec<Stage, unknown, ResultSchemas> = Schema.Record(
  Schema.String,
  Schema.Unknown,
)
  .annotate({ identifier: 'Stage' })
  .pipe(
    Schema.decodeTo(
      Kinds,
      kindByKey<typeof Kinds.Encoded>(
        Kinds,
        stageKinds,
        noKind('a', 'stage', stageKinds),
        laterKinds,
      ),
    ),
  )
