// The engine tools that read the task and record what an agent reports:
// `get_task`, `post_update`, `add_artifact` and `add_follow_up` (see What an
// agent can do in docs/design/tasks-and-process.md#what-an-agent-can-do).

import { Effect } from 'effect'
import { holdsZero, zeroRefused } from '../definition/words.ts'
import {
  type CanonicalError,
  canonical,
  canonicalExceeds,
} from '../store/canonical.ts'
import type { DatabaseError, NoAnswerError } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import { linkPattern } from '../store/event-types.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { byStage, readState } from './state.ts'
import { textTrust } from './trust.ts'

/** The run and the attempt that call a tool, behind the fence. */
export interface ToolRun {
  readonly id: string
  readonly stage: string
  readonly attempt: number
  /** The agent of the stage, by the name of its agent file. */
  readonly actor: Actor
}

/** What `get_task` answers: each text with its trust level. */
export interface TaskView {
  readonly title: { readonly text: string; readonly trust: Trust }
  readonly body: { readonly text: string; readonly trust: Trust }
  readonly labels: {
    readonly values: ReadonlyArray<string>
    readonly trust: Trust
  }
  /** The stage at which the task stands, or nothing before its first. */
  readonly stage: string | null
  /** The latest result of each stage that has one. */
  readonly results: Readonly<
    Record<string, { readonly value: unknown; readonly trust: Trust }>
  >
  /** What a removal emptied: the title, the body and the result of a stage. */
  readonly removed: {
    readonly title: boolean
    readonly body: boolean
    readonly results: ReadonlyArray<string>
  }
}

/** What one of these tools answers the agent. */
export type EngineToolReply =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: true; readonly task: TaskView }
  | {
      readonly ok: false
      readonly fault: 'arguments' | 'limit'
      readonly message: string
    }

/** The reply of a tool, and whether the call appended an event. */
export interface ToolOutcome {
  readonly reply: EngineToolReply
  readonly appended: boolean
}

type Tool = (
  context: TaskContext,
  run: ToolRun,
  args: unknown,
) => Effect.Effect<ToolOutcome, CanonicalError | DatabaseError | NoAnswerError>

const refused = (fault: 'arguments' | 'limit', message: string) =>
  ({ reply: { ok: false, fault, message }, appended: false }) as const

// Whether the arguments are an object with the members that a tool names,
// each a text, and no other member.
const texts = (
  args: unknown,
  required: ReadonlyArray<string>,
  optional: ReadonlyArray<string> = [],
): args is Readonly<Record<string, string>> =>
  isObject(args) &&
  required.every((name) => Object.hasOwn(args, name)) &&
  Object.entries(args).every(
    ([name, value]) =>
      (required.includes(name) || optional.includes(name)) &&
      typeof value === 'string',
  )

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

// Whether the canonical form of a payload is longer than one event holds,
// as a refusal. Why a check of the whole payload: a text of any size reaches
// the tool, and the store takes a payload only up to its limit. Why the
// count first: it refuses a payload of any size without a copy of it. Why
// the form after it: a text that the form writes with escapes is up to six
// times as long there as its count.
const tooLarge = Effect.fnUntraced(function* (payload: unknown) {
  const limit = defaults.thread.payload
  const over =
    canonicalExceeds(payload, limit) || bytes(yield* canonical(payload)) > limit
  return over
    ? refused(
        'limit',
        `One event holds at most ${limit / 1024 / 1024} MB. Shorten the texts.`,
      )
    : undefined
})

// Why `toWellFormed`: the canonical form refuses half of a character pair,
// and the API replaces it in text that enters there.
const mended = (args: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(args).map(([name, text]) => [name, text.toWellFormed()]),
  )

// The refusal of arguments one of which holds a zero character, or nothing.
// Why a refusal and no replacement: a key names something, and a changed
// key names something else. The reply names the argument, so the agent
// sends the call again without the character.
const withZero = (args: Readonly<Record<string, string>>) => {
  const held = Object.keys(args).find((name) => holdsZero(args[name] ?? ''))
  return held === undefined
    ? undefined
    : refused(
        'arguments',
        `The argument ${held} ${zeroRefused}. Send the call again without that character.`,
      )
}

// Counts the events of a type that a run appended over all its attempts.
const countOfRun = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  type: string,
) {
  const [row] = yield* context.tx.query(
    `select count(*)::int as n from events
      where task = $1 and run = $2 and type = $3`,
    [context.task.id, run, type],
  )
  return Number(row?.n)
})

/**
 * Answers the title, the body, the labels, the stage, the latest result of
 * each stage and what a removal emptied, each text with its trust level. It
 * adds no marks and records no read.
 */
const getTask: Tool = Effect.fnUntraced(function* (context, _run, args) {
  if (!isObject(args) || Object.keys(args).length > 0) {
    return refused('arguments', 'get_task takes no argument')
  }
  const { tx, task } = context
  const state = yield* readState(tx, task.id)
  const trust = yield* textTrust(tx, task.id)
  const results = Object.fromEntries(
    Object.entries(state.results).map(([stage, value]) => [
      stage,
      // Why the lowest level for a result without one: a reader trusts it
      // the least.
      { value, trust: byStage(trust.results, stage) ?? 'external' },
    ]),
  )
  const emptied = state.emptied
  return {
    reply: {
      ok: true,
      task: {
        title: { text: task.title, trust: trust.title },
        body: { text: task.inputs.body, trust: trust.body },
        labels: { values: task.labels, trust: trust.labels },
        stage: state.stage ?? null,
        results,
        removed: {
          title: emptied.some((copy) => copy.what === 'title'),
          body: emptied.some((copy) => copy.what === 'body'),
          results: [
            ...new Set(
              emptied.flatMap((copy) =>
                copy.what === 'result' ? [copy.stage] : [],
              ),
            ),
          ],
        },
      },
    },
    appended: false,
  } satisfies ToolOutcome
})

/** Appends `update.posted` with the text, up to the limits of a run. */
const postUpdate: Tool = Effect.fnUntraced(function* (context, run, args) {
  if (!texts(args, ['text'])) {
    return refused(
      'arguments',
      'post_update takes one argument, text, which holds the update',
    )
  }
  const zero = withZero(args)
  if (zero !== undefined) return zero
  const { text } = mended(args)
  const { updates, updateBytes } = defaults.tools
  if (bytes(text ?? '') > updateBytes) {
    return refused(
      'limit',
      `An update holds at most ${updateBytes / 1024} KB of text. Shorten it, or put a long text into a file that you push.`,
    )
  }
  if ((yield* countOfRun(context, run.id, 'update.posted')) >= updates) {
    return refused('limit', `A run posts at most ${updates} updates.`)
  }
  yield* context.append({
    type: 'update.posted',
    payload: { text: text ?? '' },
    actor: run.actor,
    trust: 'agent',
    run: run.id,
    attempt: run.attempt,
  })
  return {
    reply: { ok: true, message: 'The update is posted.' },
    appended: true,
  } satisfies ToolOutcome
})

/**
 * Appends `artifact.added` with a link and an optional title, up to the
 * artifacts that the tool attaches for a run. The artifacts that a stage
 * declares carry no run and are not counted.
 */
const addArtifact: Tool = Effect.fnUntraced(function* (context, run, args) {
  if (!texts(args, ['url'], ['title'])) {
    return refused(
      'arguments',
      'add_artifact takes url, which holds the link, and an optional title',
    )
  }
  const zero = withZero(args)
  if (zero !== undefined) return zero
  const { url = '', title } = mended(args)
  if (!linkPattern.test(url)) {
    return refused(
      'arguments',
      'The link is no http or https address without white space, quotes, angle brackets or control characters.',
    )
  }
  const limit = defaults.tools.artifacts
  if ((yield* countOfRun(context, run.id, 'artifact.added')) >= limit) {
    return refused('limit', `A run attaches at most ${limit} artifacts.`)
  }
  const payload = { ...(title === undefined ? {} : { title }), url }
  const large = yield* tooLarge(payload)
  if (large !== undefined) return large
  yield* context.append({
    type: 'artifact.added',
    payload,
    actor: run.actor,
    trust: 'agent',
    run: run.id,
    attempt: run.attempt,
  })
  return {
    reply: { ok: true, message: 'The artifact is attached.' },
    appended: true,
  } satisfies ToolOutcome
})

/**
 * Appends `follow_up.added` with the stage of the run. A key is taken while
 * a `follow_up.added` of the task holds it: a repeat of it gets the same
 * reply and appends nothing. It changes nothing else of the task.
 */
const addFollowUp: Tool = Effect.fnUntraced(function* (context, run, args) {
  if (!texts(args, ['key', 'title', 'reason']) || args.key === '') {
    return refused(
      'arguments',
      'add_follow_up takes key, title and reason, each a text, and the key is not empty',
    )
  }
  const zero = withZero(args)
  if (zero !== undefined) return zero
  const { key = '', title = '', reason = '' } = mended(args)
  const { followUps, keyBytes, titleBytes } = defaults.tools
  if (bytes(key) > keyBytes) {
    return refused(
      'limit',
      `The key of a follow-up holds at most ${keyBytes} bytes.`,
    )
  }
  const { tx, task } = context
  const reply = { ok: true, message: 'The follow-up is recorded.' } as const
  // Why the thread and no table of keys: an agent wrote the key, and a
  // removal empties it in its event. A copy of it, or a digest that a reader
  // could hash guesses against, would stay. A removed follow-up holds no
  // key, so its key is free again, and it still counts for the task.
  const [kept] = yield* tx.query(
    `select 1 from events
      where task = $1 and type = 'follow_up.added' and payload ->> 'key' = $2
      limit 1`,
    [task.id, key],
  )
  if (kept !== undefined) return { reply, appended: false }
  // Why a limit of its own: the prompt of every later agent run holds the
  // title of every follow-up of the task, and it never cuts one. Why after
  // the key: a repeat of a taken key keeps nothing of its title.
  if (bytes(title) > titleBytes) {
    return refused(
      'limit',
      `The title of a follow-up holds at most ${titleBytes} bytes. Put the rest into the reason.`,
    )
  }
  const [counted] = yield* tx.query(
    `select count(*)::int as n from events
      where task = $1 and type = 'follow_up.added'`,
    [task.id],
  )
  if (Number(counted?.n) >= followUps) {
    return refused('limit', `A task holds at most ${followUps} follow-ups.`)
  }
  const payload = { key, title, reason, stage: run.stage }
  const large = yield* tooLarge(payload)
  if (large !== undefined) return large
  yield* context.append({
    type: 'follow_up.added',
    payload,
    actor: run.actor,
    trust: 'agent',
    run: run.id,
    attempt: run.attempt,
  })
  return { reply, appended: true } satisfies ToolOutcome
})

/** The tools of this module by their names. */
export const engineTools: Readonly<Record<string, Tool>> = {
  get_task: getTask,
  post_update: postUpdate,
  add_artifact: addArtifact,
  add_follow_up: addFollowUp,
}
