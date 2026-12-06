import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect'
import { DurationText } from './duration.ts'
import { definitionLimits } from './limits.ts'
import { type ResultSchemas, StageResult } from './result.ts'
import { Expression, kindByKey, listOf, mapOf, Needs, Text } from './values.ts'

// The keys that every stage may have.
const common = {
  description: Schema.optionalKey(Text),
  needs: Needs,
  when: Schema.optionalKey(Expression),
}

// The keys that say whether a stage passed.
const outcome = {
  passes: Schema.optionalKey(Expression),
  stops: Schema.optionalKey(Expression),
}

// The variables of a run: `with` holds expressions and `env` holds text.
const variables = {
  with: mapOf(Expression),
  env: mapOf(Text),
}

// An artifact is a link or a document, and never both.
const ArtifactKinds = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('url'),
    url: Expression,
    title: Schema.optionalKey(Text),
  }),
  Schema.Struct({
    kind: Schema.Literal('document'),
    document: Expression,
    title: Text,
  }),
])

export const Artifact = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    ArtifactKinds,
    kindByKey<typeof ArtifactKinds.Encoded>(
      ArtifactKinds,
      ['url', 'document'],
      'an artifact has exactly one of the keys url and document',
    ),
  ),
)
export type Artifact = typeof Artifact.Type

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
const subjectPattern =
  /^task\.results\.([A-Za-z][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/u

// What an approval asks about: the result of a stage, or one field of it.
// Another form fails in the decoding, where the problem gets its own code.
export const Subject = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Struct({ stage: Text, field: Schema.optionalKey(Text) }),
    {
      decode: SchemaGetter.transformEffect((subject: string) => {
        const [, stage, field] = subjectPattern.exec(subject) ?? []
        if (stage === undefined) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              {
                code: 'subject_form',
                message:
                  'a subject names a result or one field of it, such as task.results.spec; it is not an expression',
              },
              subject,
            ),
          )
        }
        return Effect.succeed(
          field === undefined ? { stage } : { stage, field },
        )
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
// names the kind is one of them.

export const AgentStage = Schema.Struct({
  ...common,
  agent: Text,
  prompt: Text,
  result: StageResult.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(noFields)),
  ),
  skills: listOf(Text),
  ...variables,
  artifacts: listOf(Artifact),
  ...outcome,
})

const exitCodeMessage =
  'could_not_run is an exit code, a whole number from 1 to 255, such as 75'

export const RunStage = Schema.Struct({
  ...common,
  run: Text,
  environment: Text,
  timeout: DurationText.pipe(
    Schema.withDecodingDefaultTypeKey(
      Effect.succeed(definitionLimits.actionTimeout),
    ),
  ),
  repeatable: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  secrets: listOf(Text),
  could_not_run: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt({ message: exitCodeMessage }),
      Schema.isBetween(
        { minimum: 1, maximum: 255 },
        { message: exitCodeMessage },
      ),
    ),
  ),
  result: Schema.optionalKey(StageResult),
  ...variables,
  artifacts: listOf(Artifact),
  ...outcome,
})

export const ApprovalStage = Schema.Struct({
  ...common,
  approval: Schema.Struct({
    who: Who,
    timeout: gateTimeout,
    subject: Schema.optionalKey(Subject),
  }),
  ...outcome,
})

export const SignalStage = Schema.Struct({
  ...common,
  signal: Schema.Struct({
    who: Schema.optionalKey(Who),
    on: Schema.optionalKey(Schema.Struct({ connector: Text, event: Text })),
    timeout: gateTimeout,
  }),
  ...outcome,
})

const roundsMessage = 'max is a whole number of 1 or more, such as 3'

export const LoopStage = Schema.Struct({
  ...common,
  loop: Schema.Struct({
    max: Schema.Number.check(
      Schema.isInt({ message: roundsMessage }),
      Schema.isGreaterThanOrEqualTo(1, { message: roundsMessage }),
    ).pipe(
      Schema.withDecodingDefaultKey(
        Effect.succeed(definitionLimits.loopRounds),
      ),
    ),
    stages: Schema.Record(
      Text,
      Schema.suspend((): Schema.Codec<Stage, unknown, ResultSchemas> => Stage),
    ),
  }),
})

// A parsed stage carries its kind: the key that names it.
const AgentKind = Schema.Struct({
  kind: Schema.Literal('agent'),
  ...AgentStage.fields,
})
const RunKind = Schema.Struct({
  kind: Schema.Literal('run'),
  ...RunStage.fields,
})
const ApprovalKind = Schema.Struct({
  kind: Schema.Literal('approval'),
  ...ApprovalStage.fields,
})
const SignalKind = Schema.Struct({
  kind: Schema.Literal('signal'),
  ...SignalStage.fields,
})
const LoopKind = Schema.Struct({
  kind: Schema.Literal('loop'),
  ...LoopStage.fields,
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

export const stageKinds = [
  'agent',
  'run',
  'approval',
  'signal',
  'loop',
] as const

const Kinds = Schema.Union([
  AgentKind,
  RunKind,
  ApprovalKind,
  SignalKind,
  LoopKind,
])

// A stage of the process, of the kind that its key names.
export const Stage: Schema.Codec<Stage, unknown, ResultSchemas> = Schema.Record(
  Schema.String,
  Schema.Unknown,
).pipe(
  Schema.decodeTo(
    Kinds,
    kindByKey<typeof Kinds.Encoded>(
      Kinds,
      stageKinds,
      'a stage has exactly one of the keys agent, run, approval, signal and loop',
    ),
  ),
)
