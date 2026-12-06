import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect'
import { DurationText } from './duration.ts'
import { didYouMean, type UnexpectedKeyProblem } from './issues.ts'
import { laterPlaces, severalEvents } from './later.ts'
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

// The key that parsing adds to say what kind a map is. No author writes it.
const parsedKind = <const Kind extends string>(kind: Kind) =>
  Schema.Literal(kind).annotate({ parsedOnly: true })

// An artifact is a link or a document, and never both.
const ArtifactKinds = Schema.Union([
  Schema.Struct({
    kind: parsedKind('url'),
    url: Expression,
    title: Schema.optionalKey(Text),
  }).annotate({ place: 'an artifact' }),
  Schema.Struct({
    kind: parsedKind('document'),
    document: Expression,
    title: Text,
  }).annotate({ place: 'an artifact' }),
])

// What a map that one key must say the kind of is told when it has none of
// these keys, or more than one. A key that is near one of them was meant.
function noKind(article: string, noun: string, keys: ReadonlyArray<string>) {
  const what = `${article} ${noun}`
  const list = `${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}`
  return (present: ReadonlyArray<string>, written: ReadonlyArray<string>) => {
    if (present.length > 1) {
      const named = present.map((key) => `"${key}"`)
      return {
        message: `${what} has only one of the keys ${list}, and this one has ${named.slice(0, -1).join(', ')} and ${named.at(-1)}`,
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

export const Artifact = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    ArtifactKinds,
    kindByKey<typeof ArtifactKinds.Encoded>(
      ArtifactKinds,
      ['url', 'document'],
      noKind('an', 'artifact', ['url', 'document']),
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
  }).annotate(laterPlaces('approval')),
  ...outcome,
})

export const SignalStage = Schema.Struct({
  ...common,
  signal: Schema.Struct({
    who: Schema.optionalKey(Who),
    on: Schema.optionalKey(
      Schema.Struct({ connector: Text, event: Text }).annotate(severalEvents),
    ),
    timeout: gateTimeout,
  }).annotate(laterPlaces('signalGate')),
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
  agent: Object.keys(AgentStage.fields),
  run: Object.keys(RunStage.fields),
  approval: Object.keys(ApprovalStage.fields),
  signal: Object.keys(SignalStage.fields),
  loop: Object.keys(LoopStage.fields),
}
const keysUnder: Partial<Record<StageKind, ReadonlyArray<string>>> = {
  approval: Object.keys(ApprovalStage.fields.approval.fields),
  signal: Object.keys(SignalStage.fields.signal.fields),
  loop: Object.keys(LoopStage.fields.loop.fields),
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
      message: `"${key}" is for a stage with ${kinds.map((other) => `"${other}"`).join(' or ')}`,
    }
  }
  for (const key of keysUnder[kind] ?? []) {
    problems[key] = { message: `"${key}" belongs under "${kind}"` }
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
        message: `a loop has no result of its own; put "${key}" on a stage inside it`,
      },
    ]),
  ),
}

// A parsed stage carries its kind: the key that names it. Each kind names
// itself in the problems of its keys.
const AgentKind = Schema.Struct({
  kind: parsedKind('agent'),
  ...AgentStage.fields,
}).annotate({
  place: 'an agent stage',
  unexpectedKeys: keysOfOtherKinds('agent'),
  ...laterPlaces('stage', 'agentStage'),
})
const RunKind = Schema.Struct({
  kind: parsedKind('run'),
  ...RunStage.fields,
}).annotate({
  place: 'an action stage',
  unexpectedKeys: keysOfOtherKinds('run'),
  ...laterPlaces('stage'),
})
const ApprovalKind = Schema.Struct({
  kind: parsedKind('approval'),
  ...ApprovalStage.fields,
}).annotate({
  place: 'an approval gate',
  unexpectedKeys: keysOfOtherKinds('approval'),
  ...laterPlaces('stage'),
})
const SignalKind = Schema.Struct({
  kind: parsedKind('signal'),
  ...SignalStage.fields,
}).annotate({
  place: 'a signal gate',
  unexpectedKeys: keysOfOtherKinds('signal'),
  ...laterPlaces('stage'),
})
const LoopKind = Schema.Struct({
  kind: parsedKind('loop'),
  ...LoopStage.fields,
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
      noKind('a', 'stage', stageKinds),
    ),
  ),
)
