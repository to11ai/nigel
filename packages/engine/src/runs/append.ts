// A runner appends the events of a run in batches (see The event contract
// in docs/design/tasks-and-process.md#the-event-contract).

import { Effect, Exit, Schema } from 'effect'
import { graphOf } from '../engine/graph.ts'
import { canonical } from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import {
  type EventType,
  eventTypeOf,
  noUsage,
  type PayloadOf,
  type Usage,
} from '../store/event-types.ts'
import { loadDefinition } from '../store/snapshots.ts'
import type { TaskContext } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { type LockedRun, withAttempt } from './fence.ts'

/** An event as a runner sends it: its type and its payload. */
export interface AppendedEvent {
  readonly type: string
  readonly payload: unknown
}

export interface Batch {
  readonly run: string
  readonly attempt: number
  /** The key under which the batch is stored once for its run. */
  readonly key: string
  readonly events: ReadonlyArray<AppendedEvent>
}

// The types that a runner appends.
const appendable: ReadonlySet<string> = new Set<EventType>([
  'setup.output',
  'action.output',
  'agent.message',
  'tool.call',
  'usage',
  'harness.notice',
  'run.tools',
  'session.compacted',
])

// What a model wrote or did: the agent is the actor, at the level `agent`.
const byAgent: ReadonlySet<string> = new Set<EventType>([
  'agent.message',
  'tool.call',
  'usage',
  'session.compacted',
])

// The types that an attempt stores up to `defaults.runs.messages` of.
const counted: ReadonlySet<string> = new Set<EventType>([
  'agent.message',
  'tool.call',
])

/**
 * Appends a batch of events of an attempt, through the fence, in one change
 * to the task of the run. The control plane sets the actor and the level of
 * each event from its type and the attempt, and fills the runner and the
 * attempt of `run.tools` and the attempt of `session.compacted`. An event
 * whose type a runner does not append, whose payload does not fit, or that
 * is above its limit refuses the whole batch with a `RunnerInputError` that
 * names its place, and nothing is written. The agent messages and tool calls
 * above the limit of an attempt are left out. A `usage` event adds to the
 * usage of the run. It answers whether this call stored the batch: a key
 * that was stored before for the run, and a batch that keeps no event,
 * store nothing.
 */
export const appendEvents = (batch: Batch) =>
  Effect.gen(function* () {
    if (batch.key === '') {
      return yield* new RunnerInputError({
        input: 'key',
        message: 'a batch has a key, which is not empty',
      })
    }
    for (const [index, event] of batch.events.entries()) {
      if (!appendable.has(event.type)) {
        return yield* refuse(
          index,
          `the event ${index} has the type ${event.type}, which a runner does not append`,
        )
      }
    }
    return yield* withAttempt(batch.run, batch.attempt, (context, run) =>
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
        yield* tx.query(
          'insert into batches (run, key, task) values ($1, $2, $3)',
          [run.id, batch.key, context.task.id],
        )
        for (const event of kept) {
          if (event.type === 'usage') {
            usage = added(usage, event.payload as PayloadOf<'usage'>)
          }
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
    )
  })

const refuse = (index: number, message: string) =>
  new RunnerInputError({ input: 'events', event: index, message })

interface CheckedEvent {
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
    if (byAgent.has(event.type) && agent === undefined) {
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
    const over = overLimit(event.type, payload, form.success)
    if (over !== undefined) return yield* refuse(index, `${named} ${over}`)
    events.push(
      byAgent.has(event.type)
        ? { type: event.type, payload, actor: agent as Actor, trust: 'agent' }
        : { type: event.type, payload, actor: runner, trust: 'external' },
    )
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

const bytes = (text: unknown) => Buffer.byteLength(String(text), 'utf8')

// What the event holds above its limit, or nothing.
const overLimit = (type: string, payload: unknown, form: string) => {
  const { textBytes, eventBytes } = defaults.runs
  const members = payload as Readonly<Record<string, unknown>>
  if (type === 'agent.message' && bytes(members.text) > textBytes) {
    return `holds more than ${textBytes / 1024} KB of text`
  }
  if (type === 'session.compacted' && bytes(members.summary) > textBytes) {
    return `holds a summary of more than ${textBytes / 1024} KB`
  }
  // The mark of output that was left out holds no text.
  if (
    (type === 'setup.output' || type === 'action.output') &&
    typeof members.text === 'string' &&
    bytes(members.text) > eventBytes
  ) {
    return `holds more than ${eventBytes / 1024} KB of output`
  }
  if (type === 'tool.call' && bytes(form) > eventBytes) {
    return `is larger than ${eventBytes / 1024} KB`
  }
  if (bytes(form) > defaults.thread.payload) {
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

// The usage of the attempt with a usage event added: the newest size of the
// context, the tokens added for each model and kind, and the newest cost.
const added = (usage: Usage, report: PayloadOf<'usage'>): Usage => {
  const tokens = usage.tokens.map((counted) => ({ ...counted }))
  for (const count of report.tokens ?? []) {
    const same = tokens.find(
      ({ model, kind }) => model === count.model && kind === count.kind,
    )
    if (same === undefined) tokens.push({ ...count })
    else same.count += count.count
  }
  return {
    ...usage,
    ...(report.context === undefined ? {} : { context: report.context }),
    tokens,
    ...(report.cost === undefined ? {} : { cost: report.cost }),
  }
}
