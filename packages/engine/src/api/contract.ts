import { Schema } from 'effect'
import { Actor, Event } from '../store/event.ts'
import { Text } from '../store/input.ts'

export const Health = Schema.Struct({ ok: Schema.Literal(true) })

export const Verify = Schema.Struct({
  head: Schema.optionalKey(
    Schema.Struct({ cursor: Schema.String, hash: Text }),
  ),
})

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const PageQuery = Schema.Struct({
  after: Schema.optional(Schema.String),
  class: Schema.optional(Event.fields.class),
})
const { hash_v, payload_hash, prev_hash, ...fields } = Event.fields
export const Evidence = Schema.Struct({
  ...fields,
  cursor: Schema.NonEmptyString,
  actor: Schema.Struct({ ...Actor.fields, kind: Schema.NonEmptyString }),
  payload: Schema.Json,
  hashV: hash_v,
  payloadHash: payload_hash,
  prevHash: prev_hash,
}).pipe(
  Schema.encodeKeys({
    hashV: 'hash_v',
    payloadHash: 'payload_hash',
    prevHash: 'prev_hash',
  }),
)

export const Page = Schema.Struct({
  events: Schema.Array(Evidence),
  nextCursor: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
  retention: Schema.optionalKey(
    Schema.Struct({
      streamEventsDeleted: Count,
      transcriptsDeleted: Count,
    }).pipe(
      Schema.encodeKeys({
        streamEventsDeleted: 'stream_events_deleted',
        transcriptsDeleted: 'transcripts_deleted',
      }),
    ),
  ),
}).pipe(Schema.encodeKeys({ nextCursor: 'next_cursor', hasMore: 'has_more' }))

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
