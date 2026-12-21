import { Context, Effect, Schema, type Scope } from 'effect'
import { type Masker, maskerOf, maskText } from '../runner/step.ts'
import { withHalvesReplaced, zeroCharacterAt } from '../store/canonical.ts'

interface LocalValues {
  token: string
  stored: ReadonlyMap<string, string>
  declared: readonly string[]
  environment: Readonly<Record<string, string | undefined>>
}

// Routes pass only their content fields, never identifiers or the override.
const Content = Schema.Struct({
  title: Schema.optional(Schema.String),
  body: Schema.optional(Schema.String),
  comment: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Json),
  result: Schema.optional(Schema.Json),
  reason: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  paths: Schema.optional(Schema.Array(Schema.String)),
  labels: Schema.optional(Schema.Array(Schema.String)),
})
type Content = typeof Content.Type

const possibleSecrets = [
  /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprse]-|xapp-|glpat-|npm_|AIza)[\w-]{20,}/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bBearer +[\w.~+/-]{20,}/i,
  /\beyJ[\w-]{5,128}\.[\w-]+\.[\w-]+/,
  /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED |DSA )?PRIVATE KEY-----/i,
]

const invalid = () =>
  new ContentError({
    status: 422,
    code: 'invalid_input',
    message: 'Invalid content.',
  })

export class ContentError extends Schema.TaggedError<ContentError>()(
  'ContentError',
  {
    status: Schema.Literals([422, 503]),
    code: Schema.String,
    message: Schema.String,
    field: Schema.optionalKey(Schema.String),
  },
) {}

const unavailable = () =>
  new ContentError({
    status: 503,
    code: 'masking_unavailable',
    message: 'Cannot read masking values.',
  })

function localMasker(
  { token, stored, declared, environment }: LocalValues,
  binary = false,
) {
  const values = new Set(stored.values())
  values.add(token)
  for (const name of declared) {
    if (stored.has(name)) continue
    const value = Object.hasOwn(environment, name)
      ? environment[name]
      : undefined
    if (value !== undefined) values.add(value)
  }
  return maskerOf(values, binary)
}

export class ContentCheck extends Context.Service<
  ContentCheck,
  {
    check(
      input: Content,
      keepPossibleSecrets?: boolean,
    ): Effect.Effect<
      { content: Content; masking?: { replacements: number }; binary?: Masker },
      ContentError,
      Scope.Scope
    >
  }
>()('@nigel/engine/api/ContentCheck') {
  static local(read: Effect.Effect<LocalValues, unknown, Scope.Scope>) {
    return ContentCheck.of({
      check: Effect.fnUntraced(function* (
        input: Content,
        keepPossibleSecrets = false,
      ) {
        const repaired = yield* Effect.mapError(
          withHalvesReplaced(input),
          invalid,
        )
        if (
          zeroCharacterAt(repaired) ||
          Object.keys(input).some(
            (name) => !Object.hasOwn(Content.fields, name),
          )
        )
          return yield* invalid()
        if (Object.values(input).every((value) => value === undefined))
          return { content: input }
        const values = yield* Effect.mapError(read, unavailable)
        const masker = localMasker(values)
        let replacements = 0
        let unsafe: string | undefined
        let possible: string | undefined
        function visit(value: unknown, field: string, key = false): unknown {
          if (typeof value === 'string') {
            const masked = maskText(masker, value)
            if (
              masked.replacements &&
              (key || field === 'files' || field === 'labels')
            )
              unsafe ??= field
            if (
              keepPossibleSecrets !== true &&
              possibleSecrets.some((pattern) => pattern.test(masked.text))
            )
              possible ??= field
            replacements += masked.replacements
            return masked.text
          }
          if (Array.isArray(value))
            return value.map((item) => visit(item, field))
          if (value === null || typeof value !== 'object') return value
          return Object.fromEntries(
            Object.entries(value).map(([name, item]) => {
              visit(name, field, true)
              return [name, visit(item, field)]
            }),
          )
        }
        const content = Object.fromEntries(
          Object.entries(repaired as Content).map(([field, value]) => [
            field,
            visit(value, field === 'paths' ? 'files' : field),
          ]),
        ) as Content
        if (unsafe !== undefined)
          return yield* new ContentError({
            status: 422,
            code: 'secret_in_input',
            field: unsafe,
            message: 'Remove the secret from the input.',
          })
        if (possible !== undefined)
          return yield* new ContentError({
            status: 422,
            code: 'possible_secret',
            field: possible,
            message:
              'Possible secret. Remove it or repeat with keep_possible_secrets: true.',
          })
        return {
          content,
          ...(replacements && { masking: { replacements } }),
          ...(input.paths && { binary: localMasker(values, true) }),
        }
      }),
    })
  }
}
