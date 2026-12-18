import { Schema } from 'effect'
import { Problem } from '../definition/problem.ts'
import { defaults } from '../store/defaults.ts'
import { Actor, Event } from '../store/event.ts'
import { eventTypes, Usage } from '../store/event-types.ts'
import { Text } from '../store/input.ts'
import { TaskState } from '../store/task.ts'

export const Health = Schema.Struct({ ok: Schema.Literal(true) })

const steeringFields = {
  text: Schema.String,
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}
const steeringKeys = {
  keepPossibleSecrets: 'keep_possible_secrets',
} as const
export const SteeringText = Schema.Struct(steeringFields).pipe(
  Schema.encodeKeys(steeringKeys),
)
export const Redirect = Schema.Struct({
  ...steeringFields,
  run: Schema.NonEmptyString,
}).pipe(Schema.encodeKeys(steeringKeys))

const masking = Schema.optionalKey(
  Schema.Struct({ replacements: Schema.Int.check(Schema.isGreaterThan(0)) }),
)
export const Comment = Schema.Struct({
  cursor: Schema.NonEmptyString,
  destination: Schema.Literals(['thread', 'run']),
  masking,
})

export const Closure = Schema.Struct({
  state: Schema.Literals(['answered', 'skipped', 'closed']),
  by: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.String,
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
    }),
  ),
})
export const LateComment = Schema.Struct({
  type: Schema.Literal('comment.added'),
  ...Comment.fields,
})

export const Steering = Schema.Struct({
  cursor: Schema.NonEmptyString,
  head: Schema.Struct({
    task: Schema.NonEmptyString,
    cursor: Schema.NonEmptyString,
    hash: Event.fields.hash,
  }),
  masking,
})

export const Apply = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.String),
  project: Schema.optionalKey(Schema.String),
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}).pipe(Schema.encodeKeys({ keepPossibleSecrets: 'keep_possible_secrets' }))

export const Applied = Schema.Struct({
  project: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  created: Schema.Boolean,
  renamedFrom: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  problems: Schema.Array(Problem),
  changed: Schema.Array(Schema.String),
}).pipe(Schema.encodeKeys({ renamedFrom: 'renamed_from' }))

export const CreateTask = Schema.Struct({
  project: Text,
  title: Text,
  body: Schema.optionalKey(Text),
  labels: Schema.optionalKey(Schema.Array(Text)),
  needs: Schema.optionalKey(Schema.Array(Text)),
  start: Schema.optionalKey(Text),
  creationRef: Schema.optionalKey(Text),
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}).pipe(
  Schema.encodeKeys({
    creationRef: 'creation_ref',
    keepPossibleSecrets: 'keep_possible_secrets',
  }),
)

export const uploadType = 'application/vnd.nigel.task'
export const Upload = Schema.Struct({
  task: CreateTask,
  files: Schema.Array(
    Schema.Struct({
      path: Text,
      size: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: defaults.tools.fileBytes }),
      ),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(defaults.tools.paths)),
})

export const Creation = Schema.Struct({
  id: Schema.NonEmptyString,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  replayed: Schema.Boolean,
  masking,
})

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

const text = Schema.String
const integer = Schema.Int
const opened = eventTypes['gate.opened'].payload.fields
export const Opening = Schema.Struct({
  task: text,
  gate: text,
  kind: opened.kind,
  entry: opened.entry,
  role: opened.role,
  deadline: opened.deadline,
  description: Schema.optionalKey(text),
  subject: Schema.Json,
  size: opened.size,
  salt: Schema.optionalKey(text),
  digest: opened.digest,
})
const answer = {
  digest: Schema.optionalKey(text),
  board: Schema.optionalKey(eventTypes['gate.answered'].payload.fields.board),
  shown: Schema.optionalKey(eventTypes['gate.answered'].payload.fields.shown),
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}
const keep = { keepPossibleSecrets: 'keep_possible_secrets' } as const
const recovery = {
  comment: Schema.optionalKey(text),
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}
export const Recovery = Schema.Struct(recovery).pipe(Schema.encodeKeys(keep))
export const Move = Schema.Struct({ ...recovery, stage: text }).pipe(
  Schema.encodeKeys(keep),
)
export const ManualResult = Schema.Struct({
  ...recovery,
  stage: text,
  comment: text,
  result: Schema.Json,
}).pipe(Schema.encodeKeys(keep))
export const ManualReceipt = Schema.Struct({
  ...Steering.fields,
  run: Schema.NonEmptyString,
})
export const RemovePayload = Schema.Struct({
  cursor: text,
  reason: text,
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}).pipe(Schema.encodeKeys(keep))
const removed = eventTypes['payload.removed'].payload.fields
export const Removal = Schema.Struct({
  ...Steering.fields,
  removed: Schema.Literal(true),
  emptied: removed.emptied,
  deleted: removed.deleted,
  prompts: removed.prompts,
  runs: removed.runs,
  same: Schema.Array(
    Schema.Struct({
      cursor: Schema.NonEmptyString,
      type: Schema.NonEmptyString,
    }),
  ),
})
export const AcceptRisk = Schema.Struct({
  inspection: Text.check(Schema.isNonEmpty()),
  note: Text,
  keepPossibleSecrets: Schema.optionalKey(Schema.Boolean),
}).pipe(Schema.encodeKeys(keep))
const inspected = eventTypes['execution.inspected'].payload.fields
export const ExecutionRecovery = Schema.Struct({
  task: Event.fields.task,
  executions: Schema.Array(
    Schema.Struct({
      run: Schema.NonEmptyString,
      attempt: Schema.Int,
      scope: inspected.scope,
      policy: Schema.NullOr(Schema.Literals(['verified', 'trusted_local'])),
      terminationPending: Schema.Boolean,
      cleanupPending: Schema.Boolean,
      inspection: Schema.NullOr(
        Schema.Struct({
          cursor: Event.fields.cursor,
          evidence: inspected.evidence,
          risk: inspected.risk,
          outcome: inspected.outcome,
        }),
      ),
      accepted: Schema.NullOr(
        Schema.Struct({
          cursor: Event.fields.cursor,
          by: text,
          inspection: Event.fields.cursor,
        }),
      ),
    }).pipe(
      Schema.encodeKeys({
        terminationPending: 'termination_pending',
        cleanupPending: 'cleanup_pending',
      }),
    ),
  ),
})
export const Retry = Schema.Struct({
  ...recovery,
  failure: Text.check(Schema.isNonEmpty()),
}).pipe(Schema.encodeKeys(keep))
export const Raise = Schema.Struct({
  ...recovery,
  // Why accept all numbers here: a nonfinite client value travels as JSON null
  // and gets the same field refusal as any other invalid limit.
  durationMs: Schema.Number,
}).pipe(Schema.encodeKeys({ ...keep, durationMs: 'duration_ms' }))
export const Recovered = Schema.Struct({
  ...Steering.fields,
  run: Schema.optionalKey(Schema.NonEmptyString),
  budget: Schema.optionalKey(
    Schema.Struct({
      oldMs: Schema.NullOr(Schema.Int),
      newMs: Schema.Int,
      activeMs: Schema.Int,
    }).pipe(
      Schema.encodeKeys({
        oldMs: 'old_ms',
        newMs: 'new_ms',
        activeMs: 'active_ms',
      }),
    ),
  ),
})
export const Decision = Schema.Struct({
  ...answer,
  decision: Schema.Literals(['approved', 'rejected']),
  note: Schema.optionalKey(text),
}).pipe(Schema.encodeKeys(keep))
export const Signal = Schema.Struct({ ...answer, payload: Schema.Json }).pipe(
  Schema.encodeKeys(keep),
)
export const GateReply = Steering
const source = { stage: text, visit: integer, cursor: text }
const verdict = Schema.optionalKey(
  Schema.Struct({ ok: Schema.Boolean, exitCode: integer }).pipe(
    Schema.encodeKeys({ exitCode: 'exit_code' }),
  ),
)
const run = {
  ...source,
  type: Schema.Literal('run.ended'),
  run: text,
  byHand: Schema.Boolean,
}
const gate = { ...source, type: Schema.Literal('gate.answered'), gate: text }
const byHand = { byHand: 'by_hand' } as const
export const CurrentResult = Schema.Union([
  Schema.Struct({ ...run, verdict, value: Schema.Json }).pipe(
    Schema.encodeKeys(byHand),
  ),
  Schema.Struct({ ...gate, value: Schema.Json }),
])
const head = Schema.Struct({ task: text, cursor: text, hash: text })
export const TaskList = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: text,
      reference: text,
      state: TaskState,
      stage: Schema.NullOr(text),
      title: text,
    }),
  ).check(Schema.isMaxLength(defaults.inspection.recentTasks)),
})

export const FileManifest = Schema.Array(
  Schema.Struct({
    path: text,
    digest: text,
    size: integer,
    stage: text,
    cursor: text,
    trust: text,
  }),
)

const receipt =
  eventTypes['steering.delivered'].payload.fields.messages.value.fields
const message = {
  run: text,
  id: receipt.id,
  kind: receipt.kind,
  events: Schema.Array(text),
}

export const TaskDetail = Schema.Struct({
  used: Schema.Struct({
    activeMs: integer,
    tokens: Schema.Array(
      Schema.Struct({
        model: text,
        kind: text,
        count: Schema.Union([
          integer,
          text.check(Schema.isPattern(/^[0-9]+$/u)),
        ]),
      }),
    ),
    costUsd: Schema.NullOr(Schema.Finite),
    complete: integer,
    partial: integer,
    unknown: integer,
  }).pipe(Schema.encodeKeys({ activeMs: 'active_ms', costUsd: 'cost_usd' })),
  provisional: Schema.NullOr(
    Schema.Struct({
      run: text,
      attempt: integer,
      activeMs: integer,
      usage: Usage,
    }).pipe(Schema.encodeKeys({ activeMs: 'active_ms' })),
  ),
  steering: Schema.Struct({
    messages: Schema.Array(
      Schema.Union([
        Schema.Struct({
          ...message,
          state: Schema.Literal('delivered'),
          way: receipt.way,
        }),
        Schema.Struct({
          ...message,
          state: Schema.Literals([
            'queued',
            'pending',
            'unconfirmed_at_attempt_end',
            'removed',
          ]),
        }),
      ]),
    ),
    outstanding: integer,
    unconfirmedAtAttemptEnd: integer,
  }).pipe(
    Schema.encodeKeys({
      unconfirmedAtAttemptEnd: 'unconfirmed_at_attempt_end',
    }),
  ),
  results: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...run, verdict }).pipe(Schema.encodeKeys(byHand)),
      Schema.Struct(gate),
    ]),
  ),
  removedResults: Schema.Array(text),
  id: text,
  project: text,
  projectName: text,
  createdCursor: text,
  number: integer,
  definitionVersion: integer,
  title: text,
  labels: Schema.Array(text),
  state: TaskState,
  reason: Schema.NullOr(text),
  failure: Schema.optionalKey(Schema.NonEmptyString),
  stage: Schema.NullOr(text),
  visits: Schema.Record(text, integer),
  needs: Schema.Array(
    Schema.Struct({
      id: text,
      state: TaskState,
      reference: Schema.optionalKey(text),
    }),
  ),
  questions: Schema.Array(
    Schema.Struct({
      number: integer,
      run: text,
      text,
      asked: Schema.NullOr(Schema.Array(text)),
    }),
  ),
  gates: Schema.Array(
    Schema.Struct({
      gate: text,
      entry: integer,
      kind: text,
      digest: text,
      role: text,
      subject: Schema.NullOr(
        Schema.Struct({ stage: text, field: Schema.optionalKey(text) }),
      ),
      removed: Schema.Boolean,
      fileCount: integer,
    }).pipe(Schema.encodeKeys({ fileCount: 'file_count' })),
  ),
  run: Schema.NullOr(
    Schema.Struct({
      id: text,
      stage: text,
      entry: integer,
      kind: text,
      agent: Schema.NullOr(text),
      state: text,
      attempt: Schema.NullOr(integer),
    }),
  ),
  queuedRun: Schema.NullOr(
    Schema.Struct({
      id: text,
      waitsForPlace: Schema.NullOr(Schema.Boolean),
    }).pipe(Schema.encodeKeys({ waitsForPlace: 'waits_for_place' })),
  ),
  files: FileManifest,
  timeLimitMs: Schema.NullOr(integer),
  head,
  streamCursor: text,
}).pipe(
  Schema.encodeKeys({
    removedResults: 'removed_results',
    projectName: 'project_name',
    createdCursor: 'created_cursor',
    definitionVersion: 'definition_version',
    queuedRun: 'queued_run',
    timeLimitMs: 'time_limit_ms',
    streamCursor: 'stream_cursor',
  }),
)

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
export const ActivityQuery = Schema.Struct({
  view: Schema.Literals(['activity', 'all']),
  after: Schema.optional(Schema.NonEmptyString),
  through: Schema.optional(Schema.NonEmptyString),
  recent: Schema.optional(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
    ),
  ),
})
export const Observation = Schema.Struct({
  state: TaskState,
  reason: Schema.NullOr(text),
  head,
  waitsFor: Schema.optionalKey(
    Schema.Struct({
      gates: Schema.Array(text),
      questions: Schema.Array(integer),
    }),
  ),
}).pipe(Schema.encodeKeys({ waitsFor: 'waits_for' }))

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

// Validate the envelope without projecting away fields added by a newer writer.
const envelope = Schema.toEncoded(Evidence)
export const EventEnvelope = Schema.declare<typeof envelope.Type>(
  Schema.is(envelope),
)
export const ActivityPage = Schema.Struct({
  task: Schema.NonEmptyString,
  events: Schema.Array(EventEnvelope),
  actions: Schema.Array(Schema.String),
  through: Schema.NonEmptyString,
  nextCursor: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
}).pipe(Schema.encodeKeys({ nextCursor: 'next_cursor', hasMore: 'has_more' }))

export const ConditionReads = Schema.Array(
  Schema.Struct({
    read: Schema.String,
    value: Schema.optionalKey(Schema.Json),
    missing: Schema.optionalKey(Schema.Boolean),
  }),
)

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
    problems: Schema.optionalKey(Schema.Array(Problem)),
    committed: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
})
