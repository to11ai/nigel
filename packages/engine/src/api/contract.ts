import { Schema } from 'effect'

export const Health = Schema.Struct({ ok: Schema.Literal(true) })

export const Failure = Schema.Struct({
  error: Schema.Struct({
    code: Schema.NonEmptyString,
    message: Schema.NonEmptyString,
    field: Schema.optionalKey(Schema.String),
    details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    problems: Schema.optionalKey(Schema.Array(Schema.Json)),
    committed: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
})
