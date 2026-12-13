// A runner appends the events of a run in batches (see The event contract
// in docs/design/tasks-and-process.md#the-event-contract).

import { Effect, Exit, Schema } from 'effect'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import { graphOf } from '../engine/graph.ts'
import {
  canonical,
  canonicalExceeds,
  zeroCharacterAt,
} from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import {
  type EventType,
  eventTypeOf,
  noUsage,
  type PayloadOf,
  Usage,
} from '../store/event-types.ts'
import { Name, StoredJson, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { type LockedRun, withAttempt } from './fence.ts'
import { runnerInput } from './input.ts'

const AppendedEvent = Schema.Struct({ type: Text, payload: StoredJson })

/** An event as a runner sends it: its type and its payload. */
export type AppendedEvent = typeof AppendedEvent.Type

const Batch = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The key under which the batch is stored once for its run. */
  key: Text,
  events: Schema.Array(AppendedEvent),
})

export type Batch = typeof Batch.Type

const lifecycle = [
  'sub_agent.started',
  'sub_agent.finished',
  'sub_agent.failed',
  'sub_agent.cancelled',
] as const

// The types that a runner appends.
const appendable: ReadonlySet<string> = new Set<EventType>([
  ...lifecycle,
  'setup.output',
  'action.output',
  'agent.message',
  'tool.call',
  'usage',
  'harness.notice',
  'run.tools',
  'session.compacted',
  'permission.decided',
])

// What a model wrote or did: the agent is the actor, at the level `agent`.
const byAgent: ReadonlySet<string> = new Set<EventType>([
  ...lifecycle,
  'agent.message',
  'tool.call',
  'usage',
  'session.compacted',
])

// The types that an attempt stores up to `defaults.runs.messages` of.
export const counted: ReadonlySet<string> = new Set<EventType>([
  'agent.message',
  'tool.call',
])

// The checks of a batch in front of the decode of its payloads: its key,
// its number of events, and the type of each and its size from its count of
// bytes. Why before the fence: a batch is read, checked and written in one
// change under the lock of its task, so its size is bounded before anything
// of it is read. Why before the decode: the decode reads every payload whole.
const checkBatch = Effect.fnUntraced(function* (batch: Batch) {
  if (batch.key === '') {
    return yield* new RunnerInputError({
      input: 'key',
      message: 'a batch has a key, which is not empty',
    })
  }
  const { batchEvents, keyBytes } = defaults.runs
  if (bytes(batch.key) > keyBytes) {
    return yield* new RunnerInputError({
      input: 'key',
      message: `the key of a batch has at most ${keyBytes} bytes`,
    })
  }
  if (batch.events.length > batchEvents) {
    return yield* new RunnerInputError({
      input: 'events',
      message: `a batch holds at most ${batchEvents} events, and this one holds ${batch.events.length}`,
    })
  }
  for (const [index, event] of batch.events.entries()) {
    if (!appendable.has(event.type)) {
      return yield* refuse(
        index,
        `the event ${index} has the type ${event.type}, which a runner does not append`,
      )
    }
    // Why before the fence: the canonical form of a payload is a second
    // copy of it, and the change builds it under the lock of the task. An
    // event that is too large is refused here from its size alone, so the
    // change builds the form only of an event that is not. An empty runner
    // stands for the one that the attempt fills in, which is longer.
    const sent = filled(event, '', batch.attempt)
    const over =
      overLimit(event.type, sent, (limit) => canonicalExceeds(sent, limit)) ??
      // Why the payload as it was sent as well: the decode walks it whole,
      // also a member that the attempt fills and so leaves out of `sent`.
      (sent !== event.payload &&
      canonicalExceeds(event.payload, defaults.thread.payload)
        ? `is larger than ${defaults.thread.payload / 1024 / 1024} MB as it was sent`
        : undefined)
    if (over !== undefined) {
      return yield* refuse(index, `the event ${index} (${event.type}) ${over}`)
    }
  }
})

/**
 * Appends a batch of events of an attempt, through the fence, in one change
 * to the task of the run. The control plane sets the actor and the level of
 * each event from its type and the attempt, and fills the runner and the
 * attempt of `run.tools` and the attempt of `session.compacted`. An event
 * whose type a runner does not append, whose payload does not fit, or that
 * is above its limit, or whose payload holds a zero character, refuses the
 * whole batch with a `RunnerInputError` that names its place, and nothing is
 * written. So does a batch with more events than one batch holds, and a key
 * that is empty, too long or holds a zero character. The key, the number
 * of events and the size of each are checked before the batch is decoded.
 * The agent messages and tool calls above the limit of an attempt are left
 * out. A `usage` event adds to the usage of the run. It answers whether this
 * call stored the batch: a key that was stored before for the run, and a
 * batch that keeps no event, store nothing.
 */
export const appendEvents = runnerInput(
  Batch,
  (batch) =>
    withAttempt(batch.run, batch.attempt, (context, run) =>
      Effect.gen(function* () {
        const { tx } = context
        const events = yield* checked(context, run, batch)
        const [repeat] = yield* tx.query(
          'select 1 from batches where run = $1 and key = $2',
          [run.id, batch.key],
        )
        if (repeat !== undefined) return { stored: false }
        const [row] = yield* tx.query(
          'select messages, usage from runs where id = $1',
          [run.id],
        )
        let messages = Number(row?.messages ?? 0)
        let usage = (row?.usage ?? noUsage) as Usage
        const kept = events.filter(({ type }) => {
          if (!counted.has(type)) return true
          if (messages >= defaults.runs.messages) return false
          messages += 1
          return true
        })
        // Why nothing when nothing is kept: every change appends an event,
        // and a repeat of the batch would keep nothing as well.
        if (kept.length === 0) return { stored: false }
        // Why before anything is written: the event that ends the attempt
        // carries the usage, so a usage that no event can hold would keep
        // the attempt from ending.
        for (const event of kept) {
          if (event.type !== 'usage') continue
          usage = added(usage, event.payload as PayloadOf<'usage'>)
          const fault = yield* usageFault(usage)
          if (fault !== undefined) {
            return yield* refuse(
              event.index,
              `the event ${event.index} (usage) ${fault}`,
            )
          }
        }
        yield* tx.query(
          'insert into batches (run, key, task) values ($1, $2, $3)',
          [run.id, batch.key, context.task.id],
        )
        for (const event of kept) {
          yield* context.append({
            type: event.type as EventType,
            payload: event.payload as PayloadOf<EventType>,
            actor: event.actor,
            trust: event.trust,
            run: run.id,
            attempt: batch.attempt,
          })
        }
        yield* tx.query(
          'update runs set messages = $2, usage = $3 where id = $1',
          [run.id, messages, JSON.stringify(usage)],
        )
        return { stored: true }
      }),
    ),
  { bound: checkBatch },
)

const refuse = (index: number, message: string) =>
  new RunnerInputError({ input: 'events', event: index, message })

interface CheckedEvent {
  /** The place of the event in its batch. */
  readonly index: number
  readonly type: string
  readonly payload: unknown
  readonly actor: Actor
  readonly trust: Trust
}

// The events of the batch with the members that the attempt fills, their
// actor and their level, once each fits its schema and its limit.
const checked = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  batch: Batch,
) {
  const runner: Actor = { kind: 'runner', id: String(run.holder) }
  const agent =
    run.kind === 'agent' ? yield* agentOf(context, run.stage) : undefined
  const events: Array<CheckedEvent> = []
  for (const [index, event] of batch.events.entries()) {
    const named = `the event ${index} (${event.type})`
    const decision = event.type === 'permission.decided'
    if ((byAgent.has(event.type) || decision) && agent === undefined) {
      return yield* refuse(
        index,
        `${named} needs an agent, and an action run has none`,
      )
    }
    const payload = filled(event, String(run.holder), batch.attempt)
    const type = eventTypeOf(event.type)
    const fits =
      type !== undefined &&
      Exit.isSuccess(
        Schema.decodeUnknownExit(type.payload as Schema.Codec<unknown>, {
          onExcessProperty: 'error',
        })(payload),
      )
    if (!fits) {
      return yield* refuse(
        index,
        `the payload of ${named} does not fit its schema`,
      )
    }
    const form = yield* Effect.result(canonical(payload))
    if (form._tag === 'Failure') {
      return yield* refuse(
        index,
        `the payload of ${named} cannot be stored at ${form.failure.at || '/'}: ${form.failure.message}`,
      )
    }
    const over = overLimit(
      event.type,
      payload,
      (limit) => bytes(form.success) > limit,
    )
    if (over !== undefined) return yield* refuse(index, `${named} ${over}`)
    // Why after the limit: the walk then reads a payload of a bounded size.
    const zero = zeroCharacterAt(payload)
    if (zero !== undefined) {
      return yield* refuse(
        index,
        `in the payload of ${named}, ${zeroHolder(zero)} at ${zero.at || '/'} ${zeroRefused}`,
      )
    }
    events.push({
      index,
      type: event.type,
      payload,
      actor: byAgent.has(event.type) ? (agent as Actor) : runner,
      trust: byAgent.has(event.type) || decision ? 'agent' : 'external',
    })
  }
  return events
})

// The payload with the members that the attempt fills in place of what the
// runner sent.
const filled = (event: AppendedEvent, runner: string, attempt: number) => {
  const sent = typeof event.payload === 'object' ? event.payload : {}
  if (event.type === 'run.tools') return { ...sent, runner, attempt }
  if (event.type === 'session.compacted') return { ...sent, attempt }
  return event.payload
}

// The bytes of a text in UTF-8, and nothing for a value that is no text.
const bytes = (text: unknown) =>
  typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0

// What the event holds above its limit, or nothing. `formPasses` says
// whether the canonical form of the payload is longer than a limit: from the
// form once there is one, and before that from the size of the payload.
const overLimit = (
  type: string,
  payload: unknown,
  formPasses: (limit: number) => boolean,
) => {
  const { textBytes, eventBytes } = defaults.runs
  const members: Readonly<Record<string, unknown>> = isObject(payload)
    ? payload
    : {}
  if (type === 'agent.message' && bytes(members.text) > textBytes) {
    return `holds more than ${textBytes / 1024} KB of text`
  }
  if (type === 'session.compacted' && bytes(members.summary) > textBytes) {
    return `holds a summary of more than ${textBytes / 1024} KB`
  }
  // The mark of output that was left out holds no text.
  if (
    (type === 'setup.output' || type === 'action.output') &&
    bytes(members.text) > eventBytes
  ) {
    return `holds more than ${eventBytes / 1024} KB of output`
  }
  if (
    (type === 'tool.call' ||
      type === 'permission.decided' ||
      type === 'sub_agent.started') &&
    formPasses(eventBytes)
  ) {
    return `is larger than ${eventBytes / 1024} KB`
  }
  if (formPasses(defaults.thread.payload)) {
    return `is larger than ${defaults.thread.payload / 1024 / 1024} MB`
  }
  return undefined
}

// The agent of an agent stage, as the actor of what it wrote or did.
const agentOf = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: string,
) {
  const { tx, task } = context
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const declared: Readonly<Record<string, unknown>> | undefined =
    graphOf(snapshot).stage(stage)?.stage
  if (typeof declared?.agent !== 'string') {
    return yield* Effect.die(
      new Error(`the agent stage ${stage} of the snapshot names no agent`),
    )
  }
  return { kind: 'agent', id: declared.agent } satisfies Actor
})

// The model and the kind of a count of tokens, as one text.
const pairOf = (count: { readonly model: string; readonly kind: string }) =>
  JSON.stringify([count.model, count.kind])

// The usage of the attempt with a usage event added: the newest size of the
// context, the tokens added for each model and kind, and the newest cost.
// Why a map: a search of the list for each count would take the square of
// their number.
const added = (usage: Usage, report: PayloadOf<'usage'>): Usage => {
  const counts = new Map(usage.tokens.map((count) => [pairOf(count), count]))
  for (const count of report.tokens ?? []) {
    const pair = pairOf(count)
    const before = counts.get(pair)
    counts.set(
      pair,
      before === undefined
        ? count
        : { ...before, count: before.count + count.count },
    )
  }
  return {
    ...usage,
    ...(report.context === undefined ? {} : { context: report.context }),
    tokens: [...counts.values()],
    ...(report.cost === undefined ? {} : { cost: report.cost }),
  }
}

// Why the event that ends the attempt could not carry the usage, or nothing:
// a count that added up to a number which is not safe, or a usage above its
// limit.
const usageFault = Effect.fnUntraced(function* (usage: Usage) {
  const fits = Exit.isSuccess(
    Schema.decodeUnknownExit(Usage, { onExcessProperty: 'error' })(usage),
  )
  if (!fits) {
    return 'adds up to a count of tokens that is not the same in every language'
  }
  const form = yield* Effect.result(canonical(usage))
  const { usageBytes } = defaults.runs
  return form._tag === 'Failure' || bytes(form.success) > usageBytes
    ? `makes the usage of the attempt larger than ${usageBytes / 1024} KB`
    : undefined
})
