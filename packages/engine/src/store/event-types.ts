// The registry of event types. Each type has its class, the version of its
// payload, the schema of its payload, its content members and whether it ends
// an attempt. `append` refuses a type that the registry lacks, so a type that
// no code writes yet needs no list of its own. A type is added here by the
// issue that first writes it, in the order of the names.

import { Schema } from 'effect'
import { DecisionReason } from '../definition/values.ts'
import { AttemptPolicy } from '../definition/working-tools.ts'
import { ContentReference } from './content.ts'
import { Actor, Trust } from './event.ts'

export const detachedRisk =
  'Detached work may survive outside managed process groups.'

export const ExecutionEvidence = Schema.Literals([
  'unknown',
  'occupied',
  'groups_absent',
  'verified_stop',
])

export const Recovery = Schema.Union([
  Schema.Struct({ policy: Schema.Literal('verified') }),
  Schema.Struct({
    policy: Schema.Literal('trusted_local'),
    risk: Schema.Literal(detachedRisk),
  }),
])

// A member of any of the shapes that a payload can take.
type MemberOf<T> = T extends unknown ? keyof T & string : never

export interface EventTypeEntry {
  readonly class: 'process' | 'stream'
  /** The version of the payload. It stays 1 until 0.1 is released. */
  readonly v: number
  /** A payload is checked by it, with an unknown member as a fault. */
  readonly payload: Schema.Top
  /** The members that a person, an agent or an outside system wrote. */
  readonly content: ReadonlyArray<string>
  /**
   * The members that hold a reference to stored content. `append` takes such
   * a reference only from `store` of the same change.
   */
  readonly references?: ReadonlyArray<string>
  readonly endsAttempt: boolean
}

// Why a function: it ties the content members to the members of the schema.
const eventType = <P extends Schema.Top>(
  entry: EventTypeEntry & {
    readonly payload: P
    readonly content: ReadonlyArray<MemberOf<P['Type']>>
    readonly references?: ReadonlyArray<MemberOf<P['Type']>>
  },
) => entry

// The hash of an event: 32 bytes in hex. Why the flag `u`: without it the
// published schema holds no pattern.
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

// The id of a run.
const runId = Schema.String.check(
  Schema.isPattern(/^run_[0-9a-hjkmnp-tv-z]{26}$/u),
)

// The id of a task.
const taskId = Schema.String.check(
  Schema.isPattern(/^tsk_[0-9a-hjkmnp-tv-z]{26}$/u),
)

// The name of a stage of the process of the task.
const stageName = Schema.String.annotate({
  description: 'The name of a stage of the process.',
})

// The number of an entry of a stage, counted from 1 for each stage.
const entryNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate(
  { description: 'The number of the entry of the stage, counted from 1.' },
)

// Why a run ended without a result, as a word such as `no_result`.
const runReason = Schema.String.check(Schema.isPattern(/^[a-z][a-z_]*$/u))

/**
 * The form of a link that a board shows: an http or https address without
 * white space, quotes, angle brackets or control characters. Why: a person
 * follows the link, so a `javascript:` or `data:` link would run there, and
 * a quote or an angle bracket would leave an attribute that holds it. No
 * valid address holds them unencoded.
 */
export const linkPattern = /^https?:\/\/[^\s"<>\p{Cc}]+$/u

// A verdict on one entry of a stage.
const verdict = Schema.Struct({ stage: stageName, entry: entryNumber })

const toolKind = Schema.Literals([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'other',
]).annotate({ description: 'The kind of the call.' })

// Where the subject of an approval comes from: a stage, and the field of
// its result when the subject names one.
const subjectReference = {
  stage: stageName,
  field: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The field of the result that the subject names.',
    }),
  ),
}

/**
 * The characters that `gate.refused` keeps of the digest that a refused
 * answer carried: as many as a digest has.
 */
export const refusedDigestCharacters = 64

// How often each person was refused at a gate and its entry, which the event
// that closes the gate carries. Why at least one item: the member is left
// out when nobody was refused.
const gateRefusals = Schema.Array(
  Schema.Struct({
    actor: Actor,
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
)
  .check(Schema.isMinLength(1))
  .annotate({
    description:
      'How often each person was refused at the gate and its entry, in the order of the ids of the actors. Left out when nobody was refused.',
  })

// The gates that a move or a cancel closed.
const closedGates = Schema.Array(stageName)
  .check(Schema.isMinLength(1))
  .annotate({
    description:
      'The gates that the change closed: the open gate of the entry at which the task stood. Left out when it closed none.',
  })

// The rounds of a loop that used them up.
const rounds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  description: 'The rounds of the loop, when a loop used them up.',
})

// The id of a steering message: its number within its run.
const steeringId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  description: 'The id of a steering message, its number within its run.',
})

export const SteeringWay = Schema.Literals([
  'during_turn',
  'next_turn',
]).annotate({
  description:
    'How the message arrived: it joined the running turn, or it started the next one.',
})

export type SteeringWay = typeof SteeringWay.Type

// The number of a question within its task.
const questionNumber = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
).annotate({
  description:
    'The number of the question within its task, counted from 1 over all its runs.',
})

const closedQuestions = Schema.Array(questionNumber)
  .check(Schema.isMinLength(1))
  .annotate({
    description:
      'The numbers of the questions that the change closed, in order. Left out when it closed none.',
  })

const asOwner = Schema.optionalKey(
  Schema.Literal(true).annotate({
    description:
      'Present only when a person closed a question addressed to other people.',
  }),
)

// A copy that a removal emptied: one entry for each, in the order of the
// table in "What a removal takes with it".
const emptiedCopy = Schema.Union([
  Schema.Struct({ what: Schema.Literal('title') }),
  Schema.Struct({ what: Schema.Literal('body') }),
  Schema.Struct({ what: Schema.Literal('result'), stage: Schema.String }),
  Schema.Struct({ what: Schema.Literal('run_result'), run: runId }),
  Schema.Struct({
    what: Schema.Literal('gate_subject'),
    gate: stageName,
    entry: entryNumber,
  }),
  Schema.Struct({
    what: Schema.Literal('gate_answer'),
    gate: stageName,
    entry: entryNumber,
  }),
  Schema.Struct({
    what: Schema.Literal('message'),
    run: runId,
    number: steeringId,
  }),
  Schema.Struct({ what: Schema.Literal('question'), number: questionNumber }),
  Schema.Struct({ what: Schema.Literal('answer'), number: questionNumber }),
]).annotate({ description: 'A copy that the state of the task kept.' })

// The newest size of the context, as a harness reports it.
const contextUsage = Schema.Struct({
  used: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'The tokens of the context that were used.',
  }),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'The tokens that the context holds.',
  }),
})

// Tokens for each model and kind.
const tokenCounts = Schema.Array(
  Schema.Struct({
    model: Schema.String.annotate({ description: 'The model.' }),
    kind: Schema.String.annotate({
      description:
        'The kind of the tokens as the harness or the provider names it, such as input or cache_read.',
    }),
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'The tokens of this model and kind.',
    }),
  }),
)

// The cost of the session so far, with the way that gave it.
const sessionCost = Schema.Struct({
  usd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'The cost of the session so far in US dollars.',
  }),
  source: Schema.Literals(['harness', 'price_table']).annotate({
    description:
      'Which way gave the amount: the report of the harness, or the price table.',
  }),
})

/**
 * What an attempt used: how much of the context, the tokens for each model
 * and kind, and the cost of the session so far with the way that gave it. A
 * harness that reports less leaves the rest out.
 */
export const Usage = Schema.Struct({
  partial: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: 'The harness reported a gap during this attempt.',
    }),
  ),
  context: Schema.optionalKey(
    contextUsage.annotate({ description: 'The newest size of the context.' }),
  ),
  tokens: tokenCounts.annotate({
    description: 'The tokens for each model and kind.',
  }),
  cost: Schema.optionalKey(
    sessionCost.annotate({
      description: 'The newest cost, when one is known.',
    }),
  ),
}).annotate({ description: 'What the attempt used.' })
export type Usage = typeof Usage.Type

// Names of secrets, sorted. A secret is named and never given a value.
const secretNames = Schema.Array(Schema.String)

const eventCursors = Schema.Array(
  Schema.String.check(Schema.isPattern(/^e[0-9a-z]+\.[0-9a-f]{8}$/u)),
)
const specEvents = eventCursors.annotate({
  description:
    'The cursors of the events of the prompt and the files, in the order of the thread.',
})

// What `run.spec` holds for every kind of run. The names and the trust
// levels of the variables are structure, and their values are content.
const runSpecCommon = {
  files: Schema.optionalKey(
    ContentReference.annotate({
      description:
        'The visible catalogue and selected task files as salted stored content, omitted when no files are visible.',
    }),
  ),
  environment: Schema.Struct({
    name: Schema.String.annotate({ description: 'The environment.' }),
    provider: Schema.String.annotate({
      description: 'The sandbox provider of the environment.',
    }),
    image: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The image as the environment names it.',
      }),
    ),
    secrets: secretNames.annotate({
      description: 'The names of the secrets of the setup commands, sorted.',
    }),
    setup: Schema.Array(Schema.String).annotate({
      description: 'The setup commands, in their order.',
    }),
    start: Schema.Array(Schema.String).annotate({
      description: 'The start commands, in their order.',
    }),
    warm_ms: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description:
          'The warm period in milliseconds, when the environment sets one.',
      }),
    ),
  }).annotate({ description: 'The environment of the run.' }),
  time_limit_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description:
      'The time limit of the run in milliseconds: its own limit, or what is left of the limit of the task when that is less.',
  }),
  time_limit_of: Schema.Literals(['run', 'task']).annotate({
    description:
      'Which limit the time limit is: run for the own limit of the run, task for what the task had left.',
  }),
  variables: Schema.Array(
    Schema.Struct({
      name: Schema.String.annotate({ description: 'The name of a variable.' }),
      trust: Trust.annotate({
        description: 'The trust level of the value of the variable.',
      }),
    }),
  ).annotate({
    description:
      'Every variable of the run with the trust level of its value, sorted by name.',
  }),
  // Why no member of `references`: the references stand inside the map. The
  // engine stores each value that it holds by reference in the same change.
  values: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, ContentReference]),
  ).annotate({
    description:
      'The value of each variable, by its name; a value longer than 16 KB as a reference to stored content.',
  }),
}

/** The usage of an attempt that reported none. */
export const noUsage: Usage = { tokens: [] }

// The members that `append` adds to an event that ends an attempt whose
// stream chain is open.
const streamChain = {
  stream_events: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'The number of the stream events of the attempt.',
    }),
  ),
  stream_hash: Schema.optionalKey(
    hash.annotate({
      description:
        'The hash of the last stream event of the attempt, or of its run.started event when it has none.',
    }),
  ),
}

// What the runner can find at a path that a stage declares.
export const fileFaults = [
  'missing',
  'not_regular',
  'too_large',
  'secret',
] as const

// The title of an artifact. A link or file can have one, and a document has one.
const artifactTitle = Schema.String.annotate({
  description: 'The title of the artifact.',
})

// The output of a command: the stream that it wrote to and a block of its
// text.
const outputMembers = {
  command: Schema.String.annotate({
    description: 'The command, as the definition names it.',
  }),
  stream: Schema.Literals(['out', 'error']).annotate({
    description: 'The stream that the command wrote to.',
  }),
  text: Schema.String.annotate({ description: 'A block of the output.' }),
}

// The mark of output that was left out. Why an event of its own form: the
// runner keeps the beginning and the end of the output of a run, and the
// mark between them counts what it dropped.
const leftOut = Schema.Struct({
  left_out: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description:
      'The bytes of output that the runner left out between the event before this one and the event after it.',
  }),
})

// The id of a runner.
const runnerId = Schema.String.check(Schema.isMinLength(1)).annotate({
  description: 'The id of the runner that holds the attempt.',
})

// The number of an attempt of a run, counted from 1.
const attemptNumber = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
).annotate({ description: 'The attempt of the run.' })

const execution = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  description:
    'The execution number within the attempt, assigned by the adapter.',
})
const subAgentEnd = eventType({
  class: 'process',
  v: 1,
  payload: Schema.Struct({
    execution,
    duration_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'Milliseconds between the observations of start and end.',
    }),
  }),
  content: [],
  endsAttempt: false,
})

export const eventTypes = {
  'action.output': eventType({
    class: 'stream',
    v: 1,
    // A block of the output of the command of an action, or the mark.
    payload: Schema.Union([Schema.Struct(outputMembers), leftOut]),
    content: ['text'],
    endsAttempt: false,
  }),
  'agent.message': eventType({
    class: 'stream',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({
        description: 'A whole message of the agent.',
      }),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'artifact.added': eventType({
    class: 'process',
    v: 1,
    // A link, a document or a file, and never two of them.
    payload: Schema.Union([
      Schema.Struct({
        title: Schema.optionalKey(artifactTitle),
        url: Schema.String.check(Schema.isPattern(linkPattern)).annotate({
          description:
            'The link: an http or https address without white space, quotes, angle brackets or control characters.',
        }),
      }),
      Schema.Struct({
        title: artifactTitle,
        document: ContentReference.annotate({
          description: 'The text of the document, stored once for its task.',
        }),
      }),
      Schema.Struct({
        title: Schema.optionalKey(artifactTitle),
        path: Schema.String.annotate({
          description:
            'The name of the file among the files of its task: a path relative to the workspace.',
        }),
        digest: hash.annotate({
          description: 'The SHA-256 of the bytes of the file, in hex.',
        }),
        size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: 'The bytes of the file.',
        }),
        stage: stageName.annotate({
          description: 'The stage that kept the file.',
        }),
        replaces: Schema.optionalKey(
          Schema.String.check(
            Schema.isPattern(/^e[0-9a-z]+\.[0-9a-f]{8}$/u),
          ).annotate({
            description:
              'The cursor of the file of the same path that this file takes the place of. Left out for the first file of a path.',
          }),
        ),
      }),
    ]),
    content: ['title', 'url', 'document', 'path', 'digest'],
    references: ['document'],
    endsAttempt: false,
  }),
  'background.armed': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      actions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description:
          'The actions in the background that failed for good and that an owner armed again.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'background.failed': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      kind: Schema.Literals(['unblock', 'expire', 'delete_file']).annotate({
        description:
          'The kind of the action in the background: the unblock of a task, the expiry of a gate or the deletion of a file.',
      }),
      attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'The attempts that failed.',
      }),
      fault: Schema.String.check(
        Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]*$/u),
      ).annotate({
        description:
          'The class of the fault of the last attempt, such as DatabaseError. Never its message.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'budget.raised': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      old_ms: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThan(0)).annotate({
          description:
            'The limit of the active time before the raise, in milliseconds; nothing when the task had none.',
        }),
      ),
      new_ms: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
        description: 'The new limit of the active time, in milliseconds.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'comment.added': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({ description: 'The text of the comment.' }),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'condition.evaluated': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      stage: stageName,
      key: Schema.Literals(['when', 'passes', 'stops', 'with']).annotate({
        description:
          'The key of the stage that holds the condition, or with for a value of a variable of its run that could not be worked out.',
      }),
      variable: Schema.optionalKey(
        Schema.String.annotate({
          description: 'The variable of with whose value is the expression.',
        }),
      ),
      expression: Schema.String.annotate({
        description: 'The text of the expression, as the definition holds it.',
      }),
      value: Schema.optionalKey(
        Schema.Boolean.annotate({ description: 'The value of the condition.' }),
      ),
      fault: Schema.optionalKey(
        Schema.String.annotate({
          description:
            'Why the condition could not be evaluated, in the place of a value.',
        }),
      ),
      reads: Schema.Array(
        Schema.Union([
          Schema.Struct({
            read: Schema.String,
            value: Schema.Union([
              Schema.Boolean,
              Schema.Null,
              Schema.Finite,
              Schema.String,
            ]),
          }),
          Schema.Struct({
            read: Schema.String,
            kind: Schema.Literals([
              'integer',
              'number',
              'text',
              'list',
              'map',
              'missing',
            ]),
            size: Schema.optionalKey(
              Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
            ),
          }),
        ]),
      ).annotate({
        description:
          'Each name that the expression read: true or false, null, a count of task.visits and a value of an enum as they are, and every other value by its kind and its size.',
      }),
    }),
    content: ['reads', 'fault'],
    endsAttempt: false,
  }),
  'execution.inspected': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      scope: Schema.Literal('machine'),
      evidence: ExecutionEvidence,
      risk: Schema.Literals(['may_still_act', 'detached_work', 'none']),
      outcome: Schema.Literals(['retry', 'needs_person', 'verified']),
    }),
    content: [],
    endsAttempt: false,
  }),
  'execution.risk_accepted': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      scope: Schema.Literal('machine'),
      inspection: Schema.String,
      risk: Schema.Literals(['may_still_act', 'detached_work']),
      note: Schema.String,
    }),
    content: ['note'],
    endsAttempt: false,
  }),
  'follow_up.added': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      key: Schema.String.check(Schema.isMinLength(1)).annotate({
        description:
          'The key that the agent gave the follow-up, unique within the task.',
      }),
      title: Schema.String.annotate({
        description: 'The title of the work that the agent will not do.',
      }),
      reason: Schema.String.annotate({
        description: 'Why the work is left out of this task.',
      }),
      stage: stageName.annotate({
        description: 'The stage of the run that recorded it.',
      }),
    }),
    // Why the key: the agent wrote it, so it can hold a secret.
    content: ['key', 'title', 'reason'],
    endsAttempt: false,
  }),
  'gate.answered': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gate: stageName.annotate({ description: 'The name of the gate.' }),
      entry: entryNumber,
      state: Schema.Literals(['approved', 'rejected', 'received']).annotate({
        description:
          'The answer: an approval or a rejection at an approval, and received for the payload of a signal gate.',
      }),
      note: Schema.optionalKey(
        Schema.String.annotate({
          description: 'The note of the person who decided.',
        }),
      ),
      payload: Schema.optionalKey(
        Schema.Json.annotate({
          description:
            'The payload of a signal gate: the JSON value that the person sent.',
        }),
      ),
      digest: hash.annotate({
        description:
          'The digest of the open gate, which the answer carried and the engine compared.',
      }),
      role: Schema.Literals(['approver', 'owner']).annotate({
        description: 'The role that the gate asks for.',
      }),
      board: Schema.Literals(['cli', 'api']).annotate({
        description: 'The board that the answer came through.',
      }),
      shown: Schema.Literals(['client', 'none']).annotate({
        description:
          'How the subject was shown: client when the client declared that it showed the whole subject, none when it declared nothing.',
      }),
      refusals: Schema.optionalKey(gateRefusals),
    }),
    content: ['note', 'payload'],
    endsAttempt: false,
  }),
  'gate.expired': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gate: stageName.annotate({ description: 'The name of the gate.' }),
      entry: entryNumber,
      reason: Schema.Literals(['timeout', 'subject_removed']).annotate({
        description:
          'Why the gate expired: its timeout passed, or a removal emptied its subject.',
      }),
      refusals: Schema.optionalKey(gateRefusals),
    }),
    content: [],
    endsAttempt: false,
  }),
  'gate.closed': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gate: stageName.annotate({ description: 'The name of the gate.' }),
      entry: entryNumber,
      reason: Schema.Literals(['moved', 'cancelled']).annotate({
        description:
          'Why the gate closed without an answer: a move or a cancel of the task.',
      }),
      refusals: Schema.optionalKey(gateRefusals),
    }),
    content: [],
    endsAttempt: false,
  }),
  'gate.opened': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gate: stageName.annotate({ description: 'The name of the gate.' }),
      entry: entryNumber,
      kind: Schema.Literals(['approval', 'signal']).annotate({
        description: 'The kind of the gate.',
      }),
      role: Schema.Literals(['approver', 'owner']).annotate({
        description: 'The role that may answer the gate.',
      }),
      deadline: Schema.String.check(
        Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
      ).annotate({
        description:
          'When the timeout of the gate passes: the time of the opening plus its timeout.',
      }),
      digest: hash.annotate({
        description:
          'The digest of the task, the gate, the entry, the subject and the salt of the gate, which an answer carries.',
      }),
      files: Schema.optionalKey(
        eventCursors.annotate({
          description:
            'The attachment cursors the decision covers in thread order. This does not say a person viewed the files.',
        }),
      ),
      subject: Schema.optionalKey(
        Schema.Struct(subjectReference).annotate({
          description:
            'Where the subject of an approval comes from: the result of a stage, or one field of it. A signal gate has none.',
        }),
      ),
      size: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description:
            'The bytes of the canonical form of the subject in UTF-8. A signal gate has none.',
        }),
      ),
    }),
    content: [],
    endsAttempt: false,
  }),
  'gate.refused': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gate: stageName.annotate({ description: 'The name of the gate.' }),
      reason: Schema.Literals([
        'not_open',
        'subject_removed',
        'digest_missing',
        'digest_mismatch',
      ]).annotate({
        description:
          'Why the answer was refused: the gate had no open row at the entry at which the task stood, a removal emptied its subject, the answer carried no digest, or another digest than the stored one.',
      }),
      digest: Schema.optionalKey(
        Schema.String.check(
          Schema.makeFilter(
            (text: string) => [...text].length <= refusedDigestCharacters,
            {
              expected: `a text of at most ${refusedDigestCharacters} characters`,
              toJsonSchema: () => ({ maxLength: refusedDigestCharacters }),
            },
          ),
        ).annotate({
          description: `The digest that the answer carried, cut at ${refusedDigestCharacters} characters. None when it carried none or an empty one.`,
        }),
      ),
    }),
    content: ['digest'],
    endsAttempt: false,
  }),
  'harness.notice': eventType({
    class: 'stream',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({
        description: 'What the harness or the runner says about the session.',
      }),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'loop.round_started': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      loop: stageName,
      entry: entryNumber,
      round: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'The round that starts, counted from 1 in each entry.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'memory.recorded': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      key: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The key under which the agent recorded the memory.',
      }),
      text: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'What the agent recorded for the later stages.',
      }),
      stage: stageName.annotate({
        description: 'The stage of the run that recorded it.',
      }),
      replaces: Schema.optionalKey(
        Schema.String.check(
          Schema.isPattern(/^e[0-9a-z]+\.[0-9a-f]{8}$/u),
        ).annotate({
          description:
            'The cursor of the memory of the task that held the key and that this one replaces. Left out for the first memory of a key.',
        }),
      ),
    }),
    // Why the key: the agent wrote it, so it can hold a secret. Why
    // `replaces` is structure: a removal empties the key, and the engine
    // must still know which memory a removed one replaced.
    content: ['key', 'text'],
    endsAttempt: false,
  }),
  'payload.removed': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      cursor: Schema.String.check(
        Schema.isPattern(/^e[0-9a-z]+\.[0-9a-f]{8}$/u),
      ).annotate({ description: 'The cursor of the event that was removed.' }),
      type: Schema.String.annotate({
        description: 'The type of the event that was removed.',
      }),
      reason: Schema.String.annotate({
        description: 'Why the owner removed the payload.',
      }),
      kept: Schema.Json.annotate({
        description:
          'The payload that was removed, without its content members: its structure.',
      }),
      emptied: Schema.Array(emptiedCopy).annotate({
        description: 'The copies that the removal emptied, in their order.',
      }),
      deleted: Schema.Struct({
        contents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: 'The number of the stored contents that were deleted.',
        }),
        transcripts: Schema.Array(
          Schema.Struct({
            run: runId,
            attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
          }),
        ).annotate({
          description: 'The raw transcripts that were given up.',
        }),
      }).annotate({ description: 'What the removal deleted.' }),
      prompts: Schema.Array(
        Schema.Struct({
          run: runId,
          attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        }),
      ).annotate({
        description:
          'The run and the attempt of each stored prompt that held the content and that the removal deleted, in the order of the thread.',
      }),
      runs: Schema.Array(runId).annotate({
        description:
          'The runs that read the content: each run whose prompt or file list held it, also when its run.spec was removed before, the run of a removed run.spec, and each run that was handed a steering message that held it, sorted.',
      }),
    }),
    content: ['reason'],
    endsAttempt: false,
  }),
  'question.asked': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      number: questionNumber,
      text: Schema.String.annotate({
        description: 'The question, in the words of the agent.',
      }),
      to: Schema.optionalKey(
        Schema.Array(Schema.String)
          .check(Schema.isMinLength(1), Schema.isUnique())
          .annotate({
            description:
              'The people asked, in order. Left out for a question for anyone.',
          }),
      ),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'permission.decided': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      kind: toolKind,
      subject: Schema.String,
      title: Schema.String,
      decision: Schema.Literals(['allow', 'deny']),
      rule: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description:
            'The first matching rule, counted from 1. Absent for the default allow or dismissal of an ambiguous request.',
        }),
      ),
    }),
    content: ['subject', 'title'],
    endsAttempt: false,
  }),
  'question.answered': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      number: questionNumber,
      text: Schema.String.annotate({
        description: 'The answer, in the words of the person.',
      }),
      as_owner: asOwner,
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'question.skipped': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      number: questionNumber,
      reason: Schema.Literals([
        'person',
        'redirect',
        'result',
        'run_ended',
      ]).annotate({
        description:
          'A person skipped the question, an owner redirected the run, the agent handed in a valid result, or the run ended.',
      }),
      as_owner: asOwner,
    }),
    content: [],
    endsAttempt: false,
  }),
  'answer.refused': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      number: questionNumber,
      state: Schema.Literals(['answered', 'skipped', 'closed']).annotate({
        description: 'The state that the question had: it was not open.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'redirect.requested': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({
        description: 'The new instruction of the owner.',
      }),
      result_dropped: Schema.optionalKey(
        Schema.Literal(true).annotate({
          description:
            'A redirected run dropped the result that it kept. Left out when none kept one.',
        }),
      ),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  'result.rejected': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      errors: Schema.Array(
        Schema.Struct({
          path: Schema.String.annotate({
            description:
              'Where the fault lies in the result, as a JSON pointer.',
          }),
          message: Schema.String.annotate({
            description: 'What does not fit, and what to do.',
          }),
        }),
      )
        .check(Schema.isMinLength(1))
        .annotate({ description: 'Why the result was refused.' }),
    }),
    // Why the errors: a path names keys that the writer of the result chose.
    content: ['errors'],
    endsAttempt: false,
  }),
  'result.submitted': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      stage: Schema.String.annotate({
        description: 'The stage whose result it is.',
      }),
      result: Schema.Json.annotate({
        description: 'The result: a JSON value or a reference.',
      }),
      by_hand: Schema.optionalKey(
        Schema.Literal(true).annotate({
          description:
            'True when an owner handed the result in by hand; left out for the result of an agent.',
        }),
      ),
    }),
    content: ['result'],
    endsAttempt: false,
  }),
  'retention.applied': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      deleted: Schema.Struct({
        stream_events: Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(0),
        ).annotate({
          description: 'The number of the stream events that were deleted.',
        }),
        transcripts: Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(0),
        ).annotate({
          description:
            'The number of the raw transcripts that were given up: each was stored and is now unwanted.',
        }),
      }).annotate({
        description: 'What retention deleted of the output of the task.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'run.ended': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      state: Schema.Literals(['succeeded', 'failed', 'cancelled']).annotate({
        description: 'The state in which the run ended.',
      }),
      result: Schema.optionalKey(
        Schema.Json.annotate({
          description: 'The result of the run: a JSON value or a reference.',
        }),
      ),
      reason: Schema.optionalKey(
        runReason.annotate({
          description:
            'Why a run that failed or was cancelled ended, or by_hand for a run whose result an owner handed in.',
        }),
      ),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: 'The active time of the attempt in milliseconds.',
      }),
      usage: Schema.optionalKey(
        Usage.annotate({
          description:
            'What the attempt used; nothing for a run that never started.',
        }),
      ),
      ...streamChain,
    }),
    content: ['result'],
    endsAttempt: true,
  }),
  'run.lease_expired': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Struct({
      runner: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The id of the runner that held the attempt.',
      }),
      reason: Schema.Literals(['deadline', 'runner_gone']).annotate({
        description:
          'Why the attempt ended: its deadline passed without a heartbeat, or its runner is known to be gone.',
      }),
      outcome: Schema.Literals([
        'queued',
        'failed',
        'succeeded',
        'paused',
      ]).annotate({
        description:
          'What became of the run: queued again for a next attempt, failed, succeeded with the result that the agent kept, or paused because the attempt waited for answers. A paused run whose questions are all closed is queued again at once. The run.ended after a run that failed or succeeded says the reason or holds the result.',
      }),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description:
          'The active time of the attempt in milliseconds that its last heartbeat reported.',
      }),
      usage: Usage,
      ...streamChain,
    }),
    content: [],
    endsAttempt: true,
  }),
  'run.over': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt that a change ended.
    payload: Schema.Struct({
      way: Schema.Literals(['confirmed', 'deadline', 'runner_gone']).annotate({
        description:
          'How the attempt became known to be over: its runner confirmed it, its deadline passed, or its runner is known to be gone.',
      }),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description:
          'The active time of the attempt in milliseconds that the run.ended before it did not count.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'run.paused': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Struct({
      runner: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The id of the runner that held the attempt.',
      }),
      reason: Schema.Literals(['warm_period', 'place', 'released']).annotate({
        description:
          'Why the attempt that waited for answers ended: its warm period ended, a claimed run needed its place on the runner, or its runner gave it back.',
      }),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: 'The active time of the attempt in milliseconds.',
      }),
      usage: Usage,
      ...streamChain,
    }),
    content: [],
    endsAttempt: true,
  }),
  'run.queued': eventType({
    class: 'process',
    v: 1,
    // The event names the run.
    payload: Schema.Struct({
      stage: stageName,
      entry: entryNumber,
      kind: Schema.Literals(['agent', 'action']).annotate({
        description: 'The kind of the run: of an agent stage or of an action.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'run.released': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Struct({
      runner: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The id of the runner that gave the attempt back.',
      }),
      give_backs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description:
          'The attempts of the run that were given back, this one included.',
      }),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: 'The active time of the attempt in milliseconds.',
      }),
      usage: Usage,
      ...streamChain,
    }),
    content: [],
    endsAttempt: true,
  }),
  'run.retried': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Struct({
      reason: Schema.Literals([
        'could_not_run',
        'reported_could_not_run',
      ]).annotate({
        description: 'Why the attempt could not run.',
      }),
      next_try: Schema.String.check(
        Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
      ).annotate({
        description:
          'The time before which no claim takes the run for its next attempt.',
      }),
      active_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: 'The active time of the attempt in milliseconds.',
      }),
      usage: Usage,
      ...streamChain,
    }),
    content: [],
    endsAttempt: true,
  }),
  'run.spec': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal('agent'),
        agent: Schema.String.annotate({
          description: 'The agent of the stage.',
        }),
        delegation: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              'Whether the harness may delegate in this attempt. Absent on earlier attempts.',
          }),
        ),
        policy: Schema.optionalKey(AttemptPolicy),
        harness: Schema.Struct({
          type: Schema.String.annotate({
            description: 'The type of the harness.',
          }),
          model: Schema.optionalKey(
            Schema.String.annotate({
              description: 'The model, when the agent names one.',
            }),
          ),
          auth: Schema.optionalKey(
            Schema.String.annotate({
              description:
                'The name of the secret that holds the credential of the model, when the agent names one.',
            }),
          ),
          versions: Schema.optionalKey(
            Schema.Array(Schema.String).annotate({
              description:
                'The versions that the runner named for the type at the claim, when it named any.',
            }),
          ),
        }).annotate({ description: 'The harness of the agent.' }),
        prompt: ContentReference.annotate({
          description:
            'The prompt that the engine built, as a reference to stored content with a salt of its own.',
        }),
        events: specEvents,
        // The text of the instructions and of the skills stays in the
        // definition snapshot of the task, so the digests are structure.
        instructions: hash.annotate({
          description:
            'The SHA-256 of the instructions, the body of the agent file.',
        }),
        skills: Schema.Array(
          Schema.Struct({
            name: Schema.String.annotate({ description: 'The skill.' }),
            files: Schema.Record(Schema.String, hash).annotate({
              description:
                'The SHA-256 of the text of each file of the skill, by its path in the skill.',
            }),
          }),
        ).annotate({
          description:
            'The skills of the agent, then those of the stage, each once.',
        }),
        secrets: secretNames.annotate({
          description:
            'The names of the secrets of the agent file besides the one of auth, sorted.',
        }),
        ...runSpecCommon,
      }),
      Schema.Struct({
        kind: Schema.Literal('action'),
        events: Schema.optionalKey(specEvents),
        command: Schema.String.annotate({
          description: 'The command of the action, as the stage names it.',
        }),
        repeatable: Schema.Boolean.annotate({
          description: 'Whether running the command twice does no harm.',
        }),
        could_not_run: Schema.optionalKey(
          Schema.Int.check(
            Schema.isBetween({ minimum: 1, maximum: 255 }),
          ).annotate({
            description:
              'The exit code that says the command could not run, when the action declares one.',
          }),
        ),
        secrets: secretNames.annotate({
          description: 'The names of the secrets of the command, sorted.',
        }),
        ...runSpecCommon,
      }),
    ]),
    content: ['values'],
    references: ['files'],
    endsAttempt: false,
  }),
  'run.started': eventType({
    class: 'process',
    v: 1,
    // The event names the attempt.
    payload: Schema.Struct({
      runner: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The id of the runner that holds the attempt.',
      }),
      // Attempts from before the controller recorded the policy lack it.
      recovery: Schema.optionalKey(Recovery),
      handoff: Schema.optionalKey(
        eventCursors.annotate({
          description:
            'The attachment cursors selected for the workspace in catalogue order, empty for metadata alone. This does not prove the process opened a file.',
        }),
      ),
      omittedFiles: Schema.optionalKey(
        eventCursors.annotate({
          description:
            'The catalogue cursors whose file lines the agent prompt omitted.',
        }),
      ),
    }),
    content: [],
    endsAttempt: false,
  }),
  'run.tools': eventType({
    class: 'process',
    v: 1,
    // The control plane fills the runner and the attempt from the attempt
    // of the call.
    payload: Schema.Struct({
      runner: runnerId,
      attempt: attemptNumber,
      servers: Schema.Array(
        Schema.Struct({
          name: Schema.String.annotate({
            description: 'The name under which the agent has the tool server.',
          }),
          tools: Schema.Array(
            Schema.Struct({
              name: Schema.String.annotate({ description: 'The tool.' }),
              digest: hash.annotate({
                description:
                  'The SHA-256 of the name, the description and the input schema of the tool, in the canonical form.',
              }),
            }),
          ).annotate({ description: 'The tools of the server, in its order.' }),
        }),
      ).annotate({ description: 'Each tool server of the agent.' }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'session.compacted': eventType({
    class: 'process',
    v: 1,
    // The control plane fills the attempt from the attempt of the call.
    payload: Schema.Struct({
      attempt: attemptNumber,
      summary: Schema.optionalKey(
        Schema.String.annotate({
          description: 'The summary that the harness kept of the context.',
        }),
      ),
    }),
    content: ['summary'],
    endsAttempt: false,
  }),
  'setup.output': eventType({
    class: 'stream',
    v: 1,
    // A block of the output of a setup or a start command, or the mark.
    payload: Schema.Union([
      Schema.Struct({
        ...outputMembers,
        phase: Schema.Literals(['setup', 'start']).annotate({
          description: 'Whether a setup or a start command wrote it.',
        }),
      }),
      leftOut,
    ]),
    content: ['text'],
    endsAttempt: false,
  }),
  'stage.entered': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({ stage: stageName, entry: entryNumber }),
    content: [],
    endsAttempt: false,
  }),
  'stage.not_passed': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      ...verdict.fields,
      rounds: Schema.optionalKey(rounds),
    }),
    content: [],
    endsAttempt: false,
  }),
  'stage.passed': eventType({
    class: 'process',
    v: 1,
    payload: verdict,
    content: [],
    endsAttempt: false,
  }),
  'stage.skipped': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({ stage: stageName }),
    content: [],
    endsAttempt: false,
  }),
  'steering.delivered': eventType({
    class: 'process',
    v: 1,
    // The event names the run and the attempt.
    payload: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          id: steeringId,
          kind: Schema.Literals(['answers', 'comment', 'redirect']).annotate({
            description:
              'What the message carried: the answers of a wait, a comment or a redirect.',
          }),
          way: SteeringWay,
        }),
      ).annotate({
        description:
          'The steering messages that the runner confirmed, in the order of their ids.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'sub_agent.cancelled': subAgentEnd,
  'sub_agent.failed': subAgentEnd,
  'sub_agent.finished': subAgentEnd,
  'sub_agent.started': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      execution,
      parent: Schema.NullOr(execution).annotate({
        description:
          'The parent execution, or null for a direct child of the root.',
      }),
      name: Schema.String.annotate({
        description: 'The display name of the helper.',
      }),
      model: Schema.optionalKey(
        Schema.String.annotate({ description: 'The model when known.' }),
      ),
    }),
    content: ['name', 'model'],
    endsAttempt: false,
  }),
  'task.blocked': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      needs: Schema.Array(taskId).check(Schema.isMinLength(1)).annotate({
        description:
          'The ids of the tasks that the task needs and that are not finished.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'task.cancelled': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      gates: Schema.optionalKey(closedGates),
      questions: Schema.optionalKey(closedQuestions),
    }),
    content: [],
    endsAttempt: false,
  }),
  'task.created': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      title: Schema.String.annotate({ description: 'The title of the task.' }),
      body: Schema.String.annotate({
        description: 'The body of the task. It can be empty.',
      }),
      labels: Schema.Array(Schema.String).annotate({
        description: 'The labels of the task.',
      }),
      needs: Schema.Array(taskId).annotate({
        description: 'The ids of the tasks of the project that it needs.',
      }),
      number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'The number of the task within its project.',
      }),
      definition: Schema.Struct({
        version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: 'The version of the definition snapshot.',
        }),
        digest: Schema.String.check(
          Schema.isPattern(/^[0-9a-f]{64}$/u),
        ).annotate({ description: 'The digest of the definition snapshot.' }),
      }).annotate({
        description: 'The definition snapshot that the task started with.',
      }),
      start: Schema.String.annotate({
        description:
          'The stage of the top of the process that the task starts at.',
      }),
    }),
    content: ['title', 'body'],
    endsAttempt: false,
  }),
  'task.finished': eventType({
    class: 'process',
    v: 1,
    // No member.
    payload: Schema.Record(Schema.String, Schema.Never),
    content: [],
    endsAttempt: false,
  }),
  'task.moved': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      from: Schema.optionalKey(
        stageName.annotate({
          description:
            'The stage that the task stood at; nothing when it stood at none, as a task whose start was never entered.',
        }),
      ),
      to: stageName.annotate({
        description: 'The stage where the course of the task now begins.',
      }),
      needs: Schema.optionalKey(
        Schema.Array(taskId).check(Schema.isMinLength(1)).annotate({
          description:
            'The tasks that the task needs and that were not finished: the move takes it on without them.',
        }),
      ),
      gates: Schema.optionalKey(closedGates),
      questions: Schema.optionalKey(closedQuestions),
    }),
    content: [],
    endsAttempt: false,
  }),
  'task.needs_decision': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      reason: DecisionReason.annotate({
        description:
          'Why the task needs a decision; run_failed names the reason of the run after a colon.',
      }),
      stage: Schema.optionalKey(
        stageName.annotate({ description: 'The stage that the reason is at.' }),
      ),
      rounds: Schema.optionalKey(rounds),
      files: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            fault: Schema.Literals([
              ...fileFaults,
              'unreported',
              'paths',
              'task_size',
            ]).annotate({
              description:
                'A missing input at claim or gate opening, or the fault of a declared output at the end of the run.',
            }),
            paths: Schema.Array(Schema.String)
              .check(Schema.isMinLength(1))
              .annotate({
                description:
                  'The first unmatched required selector, the first selector of an empty approval selection, or the output paths with this fault in declaration order.',
              }),
          }),
        )
          .check(Schema.isMinLength(1))
          .annotate({
            description:
              'With file_fault, the missing input selector or the declared outputs the stage could not keep, grouped by fault.',
          }),
      ),
      subject: Schema.optionalKey(
        Schema.Struct({
          ...subjectReference,
          absent: Schema.Literals(['missing', 'null', 'removed']),
        }).annotate({
          description:
            'The subject of an approval that is not there when the gate would open, with expression_error: its stage, the field when the subject names one, and whether it is missing, null or a removed result.',
        }),
      ),
    }),
    content: ['files'],
    endsAttempt: false,
  }),
  'task.retried': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      run: runId.annotate({
        description:
          'The failed run that an owner runs again; the run.queued after it names the new run.',
      }),
    }),
    content: [],
    endsAttempt: false,
  }),
  'task.unblocked': eventType({
    class: 'process',
    v: 1,
    // No member: every task that it needs is finished.
    payload: Schema.Record(Schema.String, Schema.Never),
    content: [],
    endsAttempt: false,
  }),
  'tool.call': eventType({
    class: 'stream',
    v: 1,
    // A call is stored at its start and at its end.
    payload: Schema.Struct({
      id: Schema.String.annotate({
        description: 'The id of the call within the session.',
      }),
      kind: toolKind,
      title: Schema.String.annotate({
        description: 'What the call does, as the harness names it.',
      }),
      sub_agent: Schema.optionalKey(
        Schema.String.annotate({
          description: 'The sub-agent that made the call, when one did.',
        }),
      ),
      status: Schema.Literals(['started', 'completed', 'failed']).annotate({
        description: 'Whether the call started, completed or failed.',
      }),
    }),
    content: ['title', 'sub_agent'],
    endsAttempt: false,
  }),
  'update.posted': eventType({
    class: 'process',
    v: 1,
    payload: Schema.Struct({
      text: Schema.String.annotate({
        description: 'A note of the agent on its progress.',
      }),
    }),
    content: ['text'],
    endsAttempt: false,
  }),
  usage: eventType({
    class: 'stream',
    v: 1,
    // What was used since the usage event before it. A harness that
    // reports less leaves the rest out.
    payload: Schema.Struct({
      partial: Schema.optionalKey(
        Schema.Literal(true).annotate({
          description: 'The harness knows that part of the usage is missing.',
        }),
      ),
      context: Schema.optionalKey(
        contextUsage.annotate({ description: 'The size of the context now.' }),
      ),
      tokens: Schema.optionalKey(
        tokenCounts.annotate({
          description:
            'The tokens for each model and kind since the usage event before it.',
        }),
      ),
      cost: Schema.optionalKey(
        sessionCost.annotate({
          description: 'The cost of the session so far.',
        }),
      ),
    }),
    content: [],
    endsAttempt: false,
  }),
}

export type EventType = keyof typeof eventTypes

/** The payload of an event type, as `append` takes it. */
export type PayloadOf<T extends EventType> =
  (typeof eventTypes)[T]['payload']['Type']

/** The entry of a type, or nothing for a type that is not registered. */
export function eventTypeOf(type: string): EventTypeEntry | undefined {
  const registered: Readonly<Record<string, EventTypeEntry>> = eventTypes
  return Object.hasOwn(registered, type) ? registered[type] : undefined
}
