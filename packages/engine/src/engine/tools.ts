// The engine tools that read the task and record what an agent reports:
// `get_task`, `post_update`, `ask`, `add_artifact`, `add_follow_up` and
// `remember` (see What an agent can do in
// docs/design/tasks-and-process.md#what-an-agent-can-do).

import { Effect, Schema } from 'effect'
import {
  type CanonicalError,
  canonical,
  canonicalExceeds,
} from '../store/canonical.ts'
import type { DatabaseError, NoAnswerError } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import { linkPattern, type PayloadOf } from '../store/event-types.ts'
import { Text } from '../store/input.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { structured } from './prompt.ts'
import { byStage, readState } from './state.ts'
import { toolArguments } from './tool-arguments.ts'
import { textTrust } from './trust.ts'

/** The run and the attempt that call a tool, behind the fence. */
export interface ToolRun {
  readonly id: string
  readonly stage: string
  readonly attempt: number
  /** The agent of the stage, by the name of its agent file. */
  readonly actor: Actor
  /** The valid result that the run keeps, or null. */
  readonly result: unknown
  /** The people whom `ask` can name, read before the lock. */
  readonly people: ReadonlySet<string> | undefined
  /** The file that the runner read for the path of the call, if it read one. */
  readonly file?: ReadFile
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
  | {
      readonly ok: true
      readonly message: string
      /** The numbers of the questions that `ask` opened, in its order. */
      readonly questions?: ReadonlyArray<number>
    }
  | { readonly ok: true; readonly task: TaskView }
  | {
      readonly ok: false
      readonly fault: 'arguments' | 'limit' | 'result_kept' | 'cannot_be_asked'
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

const refused = (
  fault: Extract<EngineToolReply, { readonly ok: false }>['fault'],
  message: string,
) => ({ reply: { ok: false, fault, message }, appended: false }) as const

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
const postUpdate = toolArguments(
  Schema.Struct({ text: Text }),
  'post_update takes one argument, text, which holds the update',
  Effect.fnUntraced(function* (context, run, args) {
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
  }),
)

/** A file that the runner read: the SHA-256 of its bytes in hex, and its size. */
interface ReadFile {
  readonly digest: string
  readonly size: number
}

// The refusal for the first rule that a path breaks, or nothing. Why no `.`
// either: a path names one file among the files of its task, and `out/./a`
// would name the file of `out/a` a second time.
const pathFault = (path: string) => {
  // Why `\`: a runner that reads it as a separator would read `..\a` outside
  // the workspace. Why control characters: no file name needs one. White
  // space and quotes stay, because a file name holds them, and a board
  // shows a path as text.
  if (/[\\\p{Cc}]/u.test(path)) {
    return refused(
      'arguments',
      'The path holds no \\ and no control character.',
    )
  }
  // Why: a runner that resolves the path as Windows does would read `C:/a`
  // outside the workspace, as it would read `/a`.
  if (/^[A-Za-z]:/u.test(path)) {
    return refused(
      'arguments',
      'The path does not start with a drive letter and a colon, such as C:.',
    )
  }
  if (path.startsWith('/')) {
    return refused(
      'arguments',
      'The path is relative to the workspace: it does not start with /.',
    )
  }
  const parts = path.split('/')
  if (parts.includes('..')) {
    return refused('arguments', 'The path holds no part `..`.')
  }
  if (parts.includes('.')) {
    return refused('arguments', 'The path holds no part `.`.')
  }
  if (parts.includes('')) {
    return refused(
      'arguments',
      'The path holds no empty part: no two / in a row and no / at its end.',
    )
  }
  const { pathBytes } = defaults.tools
  return bytes(path) > pathBytes
    ? refused(
        'limit',
        `A path holds at most ${pathBytes} bytes, counted in its UTF-8 form.`,
      )
    : undefined
}

// The payload of a file that the runner read for the path, or a refusal
// when the task holds its most paths or files. The file names the file of
// its path that it takes the place of. That is the newest file of the path
// whose event was not removed, unless a removed event took its place: a
// file whose newest event was removed has no older file in its place. A
// path is taken while an event that was not removed names it.
const filePayload = Effect.fnUntraced(function* (
  context: TaskContext,
  run: ToolRun,
  path: string,
  file: ReadFile,
) {
  const { tx, task } = context
  const { paths, taskFileBytes } = defaults.tools
  const [newest] = yield* tx.query(
    `select cursor from events
      where task = $1 and type = 'artifact.added' and payload ->> 'path' = $2
      order by position desc limit 1`,
    [task.id, path],
  )
  let replaces: string | undefined
  if (newest === undefined) {
    // Why a removed file counts no more: no later run is handed it, so its
    // path is listed nowhere.
    const [counted] = yield* tx.query(
      `select count(distinct payload ->> 'path')::int as n from events
        where task = $1 and type = 'artifact.added' and payload ? 'path'`,
      [task.id],
    )
    if (Number(counted?.n) >= paths) {
      return refused(
        'limit',
        `A task holds at most ${paths} paths. Put a file under a path that it holds, or pack files into one.`,
      )
    }
  } else {
    // Why the removal events: a removed event keeps `replaces` only in the
    // structure that its removal holds, which a later removal of that
    // removal holds in turn. A cursor names one event, so a `replaces` of
    // another type never holds it.
    const [taken] = yield* tx.query(
      `select 1 from events
        where task = $1 and type = 'payload.removed'
          and jsonb_path_exists(payload, '$.**.replaces ? (@ == $c)',
                                jsonb_build_object('c', $2::text))
        limit 1`,
      [task.id, newest.cursor],
    )
    if (taken === undefined) replaces = String(newest.cursor)
  }
  // Why every file that was not removed, a replaced one too: the store
  // still holds it. Why each digest once: the store holds its bytes once.
  const [held] = yield* tx.query(
    `select coalesce(sum(size), 0)::bigint as bytes,
            coalesce(bool_or(digest = $2), false) as kept
       from (select payload ->> 'digest' as digest,
                    max((payload ->> 'size')::bigint) as size
               from events
              where task = $1 and type = 'artifact.added'
                and payload ? 'digest'
              group by 1) files`,
    [task.id, file.digest],
  )
  if (held?.kept !== true && Number(held?.bytes) + file.size > taskFileBytes) {
    return refused(
      'limit',
      `The files of a task hold at most ${taskFileBytes / 1024 ** 3} GB together. Attach a smaller file, or ask an owner to remove a file.`,
    )
  }
  return {
    path,
    digest: file.digest,
    size: file.size,
    stage: run.stage,
    ...(replaces === undefined ? {} : { replaces }),
  }
})

const artifactSentence =
  'add_artifact takes url, which holds a link, or path, which names a file that you made in the workspace, and an optional title'

/**
 * Appends `artifact.added` with a link or a file and an optional title, up
 * to the artifacts that the tool attaches for a run. The artifacts that a
 * stage declares carry no run and are not counted. A file is the one that
 * the runner read for its path, with the stage of the run.
 */
const addArtifact = toolArguments(
  Schema.Struct({
    url: Schema.optionalKey(Text),
    path: Schema.optionalKey(Text),
    title: Schema.optionalKey(Text),
  }),
  artifactSentence,
  Effect.fnUntraced(function* (context, run, args) {
    const { url, path, title } = mended(args)
    const { artifacts, fileBytes } = defaults.tools
    if ((yield* countOfRun(context, run.id, 'artifact.added')) >= artifacts) {
      return refused('limit', `A run attaches at most ${artifacts} artifacts.`)
    }
    const titled = title === undefined ? {} : { title }
    let payload: PayloadOf<'artifact.added'>
    if (url !== undefined && path === undefined) {
      if (!linkPattern.test(url)) {
        return refused(
          'arguments',
          'The link is no http or https address without white space, quotes, angle brackets or control characters.',
        )
      }
      payload = { ...titled, url }
    } else if (path !== undefined && url === undefined) {
      const fault = pathFault(path)
      if (fault !== undefined) return fault
      if (run.file === undefined) {
        return refused(
          'arguments',
          'The runner read no file at the path. Name a regular file that you made in the workspace.',
        )
      }
      if (run.file.size > fileBytes) {
        return refused(
          'limit',
          `One file holds at most ${fileBytes / 1024 ** 2} MB.`,
        )
      }
      const file = yield* filePayload(context, run, path, run.file)
      if ('reply' in file) return file
      payload = { ...titled, ...file }
    } else {
      return refused('arguments', artifactSentence)
    }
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
  }),
)

/**
 * Appends `follow_up.added` with the stage of the run. A key is taken while
 * a `follow_up.added` of the task holds it: a repeat of it gets the same
 * reply and appends nothing. It changes nothing else of the task.
 */
const addFollowUp = toolArguments(
  Schema.Struct({
    key: Text.check(Schema.isMinLength(1)),
    title: Text,
    reason: Text,
  }),
  'add_follow_up takes key, title and reason, each a text, and the key is not empty',
  Effect.fnUntraced(function* (context, run, args) {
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
  }),
)

/**
 * Appends `memory.recorded` with the stage of the run. When a memory of the
 * task holds the key and no later memory replaced it, the new one names its
 * cursor as `replaces`.
 */
const remember = toolArguments(
  Schema.Struct({
    key: Text.check(Schema.isMinLength(1)),
    text: Text.check(Schema.isMinLength(1)),
  }),
  'remember takes key and text, each a text that is not empty',
  Effect.fnUntraced(function* (context, run, args) {
    const { key = '', text = '' } = mended(args)
    const { memoryKeyBytes, memoryBytes, memoryKeys, memories } = defaults.tools
    if (bytes(key) > memoryKeyBytes) {
      return refused(
        'limit',
        `The key of a memory holds at most ${memoryKeyBytes} bytes.`,
      )
    }
    if (bytes(text) > memoryBytes) {
      return refused(
        'limit',
        `A memory holds at most ${memoryBytes / 1024} KB of text. Shorten it.`,
      )
    }
    if ((yield* countOfRun(context, run.id, 'memory.recorded')) >= memories) {
      return refused('limit', `A run records at most ${memories} memories.`)
    }
    // The memories of the task that no later memory replaces, each removed
    // one with the structure that its removal kept. Why the thread and no
    // table of keys: a removal empties the key in its event, and a copy of
    // it would stay, as with the key of a follow-up. Why every removal: a
    // removed memory names what it replaced only there, and a removal can be
    // removed itself.
    const read = yield* structured(
      context.tx,
      context.task.id,
      `e.type = 'memory.recorded'`,
      [],
    )
    const recorded = read.flatMap(({ event }) =>
      event.type === 'memory.recorded' && isObject(event.payload)
        ? [{ cursor: event.cursor, payload: event.payload }]
        : [],
    )
    const replacedOnes = new Set(
      recorded.map(({ payload }) => payload.replaces),
    )
    const kept = recorded.filter(({ cursor }) => !replacedOnes.has(cursor))
    // A removed memory holds no key, so its key is free again.
    const replaces = kept.find(({ payload }) => payload.key === key)?.cursor
    // Why a new key alone counts: a memory that replaces another adds no
    // key. A removed memory still counts. Why a limit: the memories of a
    // task are written for every later stage, and their limits keep them
    // small.
    if (replaces === undefined && kept.length >= memoryKeys) {
      return refused(
        'limit',
        `A task holds at most ${memoryKeys} keys of memories. Replace the memory of a key that is taken.`,
      )
    }
    yield* context.append({
      type: 'memory.recorded',
      payload: {
        key,
        text,
        stage: run.stage,
        ...(replaces === undefined ? {} : { replaces }),
      },
      actor: run.actor,
      trust: 'agent',
      run: run.id,
      attempt: run.attempt,
    })
    return {
      reply: {
        ok: true,
        message:
          replaces === undefined
            ? 'The memory is recorded.'
            : 'The memory is recorded in the place of the one before it under this key.',
      },
      appended: true,
    } satisfies ToolOutcome
  }),
)

/**
 * Opens one or more questions: one `question.asked` for each, in the order
 * of the call, each with the next number of the task and a row in the table
 * of questions. The run and the task wait, and the reply holds the numbers
 * and tells the agent to end its turn.
 */
const ask = toolArguments(
  Schema.Struct({
    questions: Schema.Array(
      Schema.Struct({ text: Text, to: Schema.optionalKey(Schema.Array(Text)) }),
    ).check(Schema.isMinLength(1)),
  }),
  'ask takes questions, a list of one or more questions, each with text and optionally to, a list of names without repeats',
  Effect.fnUntraced(function* (context, run, args) {
    const questions = args.questions.map(({ text, to }) => ({
      text: text.toWellFormed(),
      to: to?.map((name) => name.toWellFormed()),
    }))
    const empty = questions.findIndex(({ text }) => text === '')
    if (empty >= 0) {
      return refused(
        'arguments',
        `The text of questions[${empty}] is empty. Ask in words.`,
      )
    }
    const { questionBytes } = defaults.tools
    const long = questions.findIndex(({ text }) => bytes(text) > questionBytes)
    if (long >= 0) {
      return refused(
        'limit',
        `A question holds at most ${questionBytes / 1024} KB of text, and questions[${long}] holds more. Shorten it.`,
      )
    }
    for (const [index, { to }] of questions.entries()) {
      if (to === undefined) continue
      if (to.length === 0)
        return refused(
          'arguments',
          `questions[${index}].to names nobody. Leave out to for a question for anyone.`,
        )
      const seen = new Set<string>()
      for (const name of to) {
        if (seen.has(name))
          return refused(
            'arguments',
            `questions[${index}].to names ${name} twice. Name each person once.`,
          )
        seen.add(name)
      }
    }
    // Why: a result wins over a question, so the question would be skipped at
    // once.
    if (run.result !== null) {
      return refused(
        'result_kept',
        'The run keeps a valid result, and a result wins over a question. End your turn, or hand in another result.',
      )
    }
    for (const [index, { to }] of questions.entries()) {
      const unknown = to?.find((name) => !run.people?.has(name))
      if (unknown !== undefined)
        return refused(
          'cannot_be_asked',
          `questions[${index}].to names ${unknown}, who cannot be asked. Name only people who can comment on the task, or leave out to.`,
        )
    }
    const { tx, task, append, save } = context
    // Why a limit for the open questions of a run and none for a call or a
    // task: a skill that questions a person in many rounds asks more than any
    // fixed number, and an agent in a loop reaches this limit at once.
    const { openQuestions } = defaults.tools
    const [counted] = yield* tx.query(
      `select count(*)::int as n from questions
      where task = $1 and run = $2 and state = 'open'`,
      [task.id, run.id],
    )
    const open = Number(counted?.n)
    if (open + questions.length > openQuestions) {
      return refused(
        'limit',
        `A run has at most ${openQuestions} open questions. It has ${open} open, and this call asks ${questions.length}.`,
      )
    }
    const [last] = yield* tx.query(
      'select coalesce(max(number), 0)::int as n from questions where task = $1',
      [task.id],
    )
    const payloads = questions.map(({ text, to }, index) => ({
      number: Number(last?.n) + index + 1,
      text,
      ...(to === undefined ? {} : { to }),
    }))
    // Why before the first insert: the names together can exceed one event.
    for (const payload of payloads) {
      if (payload.to === undefined) continue
      const over = yield* tooLarge(payload)
      if (over) return over
    }
    const numbers: Array<number> = []
    for (const payload of payloads) {
      const { number, text, to } = payload
      yield* tx.query(
        `insert into questions (task, number, run, text, state, asked)
       values ($1, $2, $3, $4, 'open', $5)`,
        [task.id, number, run.id, text, to ?? null],
      )
      yield* append({
        type: 'question.asked',
        payload,
        actor: run.actor,
        trust: 'agent',
        run: run.id,
        attempt: run.attempt,
      })
      numbers.push(number)
    }
    yield* tx.query(`update runs set state = 'waiting' where id = $1`, [run.id])
    yield* save({ state: 'waiting' })
    return {
      reply: {
        ok: true,
        questions: numbers,
        message: `Asked as ${numbers.length === 1 ? 'question' : 'questions'} ${listed(numbers)}. End your turn now. The answers come in your next turn.`,
      },
      appended: true,
    } satisfies ToolOutcome
  }),
)

// Numbers as a list in words: `1`, `1 and 2`, `1, 2 and 3`.
const listed = (numbers: ReadonlyArray<number>) =>
  numbers.length === 1
    ? String(numbers[0])
    : `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`

/** The tools of this module by their names. */
export const engineTools: Readonly<Record<string, Tool>> = {
  get_task: getTask,
  post_update: postUpdate,
  ask,
  add_artifact: addArtifact,
  add_follow_up: addFollowUp,
  remember,
}
