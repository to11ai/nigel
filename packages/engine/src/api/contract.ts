import { Schema } from 'effect'
import { Text } from '../store/input.ts'

export const Health = Schema.Struct({ ok: Schema.Literal(true) })

export const Verify = Schema.Struct({
  head: Schema.optionalKey(
    Schema.Struct({ cursor: Schema.String, hash: Text }),
  ),
})

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const DeletedOutput = Schema.Struct({
  run: Schema.NonEmptyString,
  attempt: Count,
  streamEvents: Count,
}).pipe(Schema.encodeKeys({ streamEvents: 'stream_events' }))
export const Verdict = Schema.Union([
  Schema.Struct({
    fits: Schema.Literal(true),
    events: Count,
    retention: Schema.optionalKey(Schema.Array(DeletedOutput)),
  }),
  Schema.Struct({
    fits: Schema.Literal(false),
    cursor: Schema.String,
    field: Schema.Literal('head'),
  }),
  Schema.Struct({
    fits: Schema.Literal(false),
    cursor: Schema.String,
    field: Schema.NonEmptyString,
    type: Schema.NonEmptyString,
  }),
])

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
