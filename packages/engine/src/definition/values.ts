import { Effect, Schema, SchemaAST, SchemaGetter, SchemaIssue } from 'effect'
import { DurationText } from './duration.ts'
import { laterPlaces } from './later.ts'

// The values that the files of a definition share. The key says what a
// value holds: text is used as it stands, and an expression is read by the
// engine.

export const Text = Schema.String

// A case names the reason exactly as the task records it.
export const DecisionReason = Text.check(
  Schema.isPattern(
    /^(?:not_passed|stopped|max_visits|expression_error|file_fault|recovery_blocked|removed_content|prompt_too_large|gate_expired|budget_time|needed_task_cancelled|engine_fault|run_failed:[a-z][a-z_]*)$/u,
  ),
)

// A CEL expression. Parsing keeps its text as it stands.
export const Expression = Schema.String

// One name or a list of names, always a list after parsing.
export const Needs = Schema.Union([Text, Schema.Array(Text)]).pipe(
  Schema.decodeTo(Schema.Array(Text), {
    decode: SchemaGetter.transform((needs: string | ReadonlyArray<string>) =>
      typeof needs === 'string' ? [needs] : needs,
    ),
    encode: SchemaGetter.transform((needs: ReadonlyArray<string>) => needs),
  }),
  Schema.withDecodingDefaultKey(Effect.succeed([])),
)

// A JSON Schema written in place.
export const JsonSchemaObject = Schema.Record(Schema.String, Schema.Unknown)

// A list that may be absent, and is then empty.
export const listOf = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))

// A map of text keys that may be absent, and is then empty.
export const mapOf = <S extends Schema.Top>(value: S) => {
  const map = Schema.Record(Schema.String, value)
  return map.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({} as typeof map.Encoded)),
  )
}

// A budget of tokens and of time, of a task or of one run.
export const Budget = Schema.Struct({
  tokens: Schema.optionalKey(
    Schema.Int.annotate({
      description: 'The most tokens that may be used, a whole number.',
    }),
  ),
  duration: Schema.optionalKey(
    DurationText.pipe(
      Schema.annotateEncoded({
        description:
          'The longest time, a duration: a whole number and a unit (ms, s, m, h or d), such as 6h.',
      }),
    ),
  ),
})
  .annotate(laterPlaces('budget'))
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed({})))

// A map whose kind one of its keys names, such as `agent` or `run` for a
// stage. The kind is chosen by that key before the map is decoded, and the
// parsed map carries it as `kind`. Why: a union of maps that fails reports
// the faults of every member, and an author meant one of them.
// `noKind` says what is wrong with a map that has none of the keys or more
// than one: it gets the keys that are present and every key of the map.
// `later` names the keys of a map without any of the keys that name a kind
// of a later milestone, each with its own problem, which is then the only
// one.
export function kindByKey<Kinds extends { readonly kind: string }>(
  kinds: Schema.Top,
  keys: ReadonlyArray<Kinds['kind']>,
  noKind: (
    present: ReadonlyArray<string>,
    written: ReadonlyArray<string>,
  ) => { readonly message: string; readonly hint?: string },
  later: (written: ReadonlyArray<string>) => ReadonlyArray<{
    readonly key: string
    readonly code: string
    readonly message: string
  }> = () => [],
) {
  return {
    decode: SchemaGetter.transformEffect(
      (map: { readonly [key: string]: unknown }) => {
        const present = keys.filter((key) => Object.hasOwn(map, key))
        const [kind] = present
        const [first, ...rest] =
          kind === undefined
            ? later(Object.keys(map)).map(
                ({ key, ...problem }) =>
                  new SchemaIssue.Pointer(
                    [key],
                    new SchemaIssue.InvalidValue(problem, map[key]),
                  ),
              )
            : []
        if (first !== undefined) {
          return Effect.fail(
            new SchemaIssue.Composite(kinds.ast, [first, ...rest], map),
          )
        }
        if (kind === undefined || present.length > 1) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              noKind(present, Object.keys(map)),
              map,
            ),
          )
        }
        // `kind` is the parsed form's key, and no author writes it. It is
        // not a key of the kind that the map has, which names its place.
        if (Object.hasOwn(map, 'kind')) {
          return Effect.fail(
            new SchemaIssue.Pointer(
              ['kind'],
              new SchemaIssue.UnexpectedKey(
                memberOf(kinds.ast, kind),
                map.kind,
              ),
            ),
          )
        }
        return Effect.succeed({ ...map, kind } as unknown as Kinds)
      },
    ),
    encode: SchemaGetter.transform(
      ({ kind: _, ...map }: Kinds): { readonly [key: string]: unknown } => map,
    ),
  }
}

// The member of a union of kinds whose `kind` is the given one.
function memberOf(kinds: SchemaAST.AST, kind: string): SchemaAST.AST {
  const members = SchemaAST.isUnion(kinds) ? kinds.types : []
  return (
    members.find(
      (member) =>
        SchemaAST.isObjects(member) &&
        member.propertySignatures.some(
          ({ name, type }) =>
            name === 'kind' &&
            SchemaAST.isLiteral(type) &&
            type.literal === kind,
        ),
    ) ?? kinds
  )
}
