import { Schema } from 'effect'

export const Health = Schema.Struct({ ok: Schema.Literal(true) })

export const FileHeaders = Schema.Struct({
  'content-type': Schema.Literal('application/octet-stream'),
  'content-length': Schema.String.check(Schema.isPattern(/^(0|[1-9]\d*)$/)),
  'content-disposition': Schema.Literal('attachment'),
  'cache-control': Schema.Literal('private, no-store'),
  'content-security-policy': Schema.Literal('sandbox'),
  'x-content-type-options': Schema.Literal('nosniff'),
  'content-digest': Schema.String.check(
    Schema.isPattern(/^sha-256=:[A-Za-z0-9+/]{43}=:$/),
  ),
  etag: Schema.String,
})

export function fileTag(task: string, cursor: string, digest: string) {
  return `"${task}:${cursor}:${digest}"`
}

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
