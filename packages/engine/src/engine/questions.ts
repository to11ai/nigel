// A person answers or skips a question that an agent asked with `ask` (see
// People: watching and steering in
// docs/design/people-and-boards.md#people-watching-and-steering).

import { Effect, Schema } from 'effect'
import { defaults } from '../store/defaults.ts'
import type { Actor, Trust } from '../store/event.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { threadHead } from '../store/thread.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { trustOf, Writer } from './create.ts'
import { endQuestions, finishWait } from './end-questions.ts'
import { endAtTaskLimit, taskTimeUsedUp } from './end-run.ts'
import { TaskRefusedError } from './errors.ts'
import { ownerInput } from './input.ts'
import { addSteering, postComment, refuseEnded } from './move.ts'
import {
  type PromptText,
  retoldAnswer,
  retoldQuestion,
  retoldSkip,
} from './prompt.ts'

/** A skip of a question of a task, by its number. */
export const QuestionSkip = Schema.Struct({
  task: Name.task,
  /** The number of the question within its task. */
  question: Schema.Number,
  writer: Writer,
  actor: InputActor,
})
export type QuestionSkip = typeof QuestionSkip.Type

/** An answer to a question of a task, by its number. */
export const QuestionAnswer = Schema.Struct({
  ...QuestionSkip.fields,
  /** Masked by the layer that calls, before it calls. */
  text: Text,
})
export type QuestionAnswer = typeof QuestionAnswer.Type

// Closing questions can append further events before the lock is released.
export const steeringEvidence = Effect.fnUntraced(function* (
  context: TaskContext,
  cursor: string,
) {
  const head = yield* threadHead(context.tx, context.task.id)
  if (!head) return yield* Effect.die(new Error('Missing head after steering'))
  return { cursor, head }
})

/**
 * Answers a question in one change. An answer to an open question appends
 * `question.answered` with the number and the text at the level of the
 * writer, and the row of the question keeps the answer and who gave it.
 * When it closed the last open question of a waiting run, the run is
 * running again (`endWait`). An answer to a question that is not open
 * appends `answer.refused` with the state of the question, and then
 * `comment.added` with the text, which goes the way of every comment, and
 * the reply names who closed the question. A number that the task does not
 * have is refused with the input `question`; an empty text, one of white
 * space only and one above its limit with the input `text`; a task that is
 * finished or cancelled with the input `state`. Nothing is written then.
 */
export const answerQuestion = ownerInput(QuestionAnswer, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const limit = defaults.answer.textBytes
      if (input.text.trim() === '') {
        return yield* new TaskRefusedError({
          input: 'text',
          message: 'an answer needs a text that is not empty',
        })
      }
      if (Buffer.byteLength(input.text, 'utf8') > limit) {
        return yield* new TaskRefusedError({
          input: 'text',
          message: `an answer has at most ${limit} bytes in UTF-8`,
        })
      }
      yield* refuseEnded(context, 'answered')
      const question = yield* readQuestion(context, input.question)
      if (question.state !== 'open') {
        // Why a comment: the text of a person who came too late still
        // reaches the agent.
        yield* context.append({
          type: 'answer.refused',
          payload: { number: question.number, state: question.state },
          actor: input.actor,
        })
        const comment = yield* postComment(context, input)
        return { ...notOpen(question), comment }
      }
      const answered = yield* context.append({
        type: 'question.answered',
        payload: {
          number: question.number,
          text: input.text,
          ...asOwner(question, input.actor),
        },
        actor: input.actor,
        trust: trustOf[input.writer],
      })
      yield* closeQuestion(context, question, 'answered', input, input.text)
      return {
        closed: 'answered',
        ...(yield* steeringEvidence(context, answered.cursor)),
      } as const
    }),
  ),
)

/**
 * Skips a question in one change: a skip of an open question appends
 * `question.skipped` with the number and the reason `person`, at the
 * default level because it holds no text, and the question is `skipped`. When it closed the last
 * open question of a waiting run, the run is running again (`endWait`). A
 * skip of a question that is not open appends nothing, and the reply names
 * who closed the question. A number that the task does not have is refused
 * with the input `question`, and a task that is finished or cancelled with
 * the input `state`. Nothing is written then.
 */
export const skipQuestion = ownerInput(QuestionSkip, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      yield* refuseEnded(context, 'skipped')
      const question = yield* readQuestion(context, input.question)
      // Why nothing is appended: a late skip holds no text to keep.
      if (question.state !== 'open') return notOpen(question)
      const skipped = yield* context.append({
        type: 'question.skipped',
        payload: {
          number: question.number,
          reason: 'person',
          ...asOwner(question, input.actor),
        },
        actor: input.actor,
      })
      yield* closeQuestion(context, question, 'skipped', input)
      return {
        closed: 'skipped',
        ...(yield* steeringEvidence(context, skipped.cursor)),
      } as const
    }),
  ),
)

interface Question {
  readonly number: number
  readonly run: string
  readonly asked: ReadonlyArray<string> | null
  readonly state: 'open' | 'answered' | 'skipped' | 'closed'
  readonly by: Actor | null
}

// In 0.1 every user is an owner. Only a question for others needs the mark.
const asOwner = ({ asked }: Pick<Question, 'asked'>, actor: Actor) =>
  asked !== null && !asked.includes(actor.name ?? actor.id)
    ? { as_owner: true as const }
    : {}

// The question of the task with the number, or the refusal of the input
// `question` when the task has none.
const readQuestion = Effect.fnUntraced(function* (
  context: TaskContext,
  number: number,
) {
  // Why the upper bound: the column is an `integer`, and the database fails
  // a larger number instead of finding no row.
  const [row] =
    Number.isSafeInteger(number) && number >= 1 && number <= 2 ** 31 - 1
      ? yield* context.tx.query(
          `select number, run, state, closed_by, asked from questions
            where task = $1 and number = $2`,
          [context.task.id, number],
        )
      : []
  if (row === undefined) {
    return yield* new TaskRefusedError({
      input: 'question',
      message: `the task ${context.task.id} has no question ${number}`,
    })
  }
  return {
    number: Number(row.number),
    run: String(row.run),
    asked: row.asked as ReadonlyArray<string> | null,
    state: row.state as Question['state'],
    by: (row.closed_by as Actor | null) ?? null,
  } satisfies Question
})

const notOpen = (question: Question) => ({
  refused: 'not_open' as const,
  state: question.state as Exclude<Question['state'], 'open'>,
  ...(question.by === null ? {} : { by: question.by }),
})

// Closes an open question in its row, and ends the wait of its run when no
// question of the run is open any more.
const closeQuestion = Effect.fnUntraced(function* (
  context: TaskContext,
  question: Question,
  state: 'answered' | 'skipped',
  input: { readonly actor: Actor },
  answer?: string,
) {
  yield* context.tx.query(
    `update questions set state = $3, answer = $4, closed_by = $5
      where task = $1 and number = $2`,
    [
      context.task.id,
      question.number,
      state,
      answer ?? null,
      JSON.stringify(input.actor),
    ],
  )
  yield* endWait(context, question.run)
})

interface Redirect {
  readonly texts: ReadonlyArray<PromptText>
  readonly cursor: string
}

export const redirectWait = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  actor: Actor,
  redirect: Redirect,
) {
  const skipped = yield* endQuestions(context, 'skipped', actor, run)
  for (const question of skipped) {
    yield* context.append({
      type: 'question.skipped',
      payload: {
        number: question.number,
        reason: 'redirect',
        ...asOwner(question, actor),
      },
      actor,
    })
  }
  yield* endWait(context, run, redirect)
})

/**
 * Ends the wait of a run when none of its questions is open, in the change
 * that closed the last one, with no event of its own. A waiting run is
 * running again and gets one steering message of the kind `answers` with
 * every question of the run that closed since it began to wait, or a
 * redirect with just the answered questions and the instruction. A paused
 * run is queued again for its next attempt and gets no message, because
 * the prompt of that attempt holds every question and every answer. The
 * task is open when it has no open question and no open gate any more. A
 * run that is queued again while its task has no time left fails with
 * `budget_time`.
 */
const endWait = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  redirect?: Redirect,
) {
  const { tx, task } = context
  const [open] = yield* tx.query(
    `select 1 from questions
      where task = $1 and run = $2 and state = 'open' limit 1`,
    [task.id, run],
  )
  if (open !== undefined) return
  const [ended] = yield* tx.query(
    `update runs
        set state = case state when 'waiting' then 'running' else 'queued' end
      where task = $1 and id = $2 and state in ('waiting', 'paused')
     returning state, attempt`,
    [task.id, run],
  )
  if (ended?.state === 'running') yield* tellAnswers(context, run, redirect)
  yield* finishWait(context, run)
  if (ended?.state === 'queued' && (yield* taskTimeUsedUp(context))) {
    yield* endAtTaskLimit(context, {
      run,
      attempt: Number(ended.attempt),
      activeMs: 0,
      afterEnd: true,
    })
  }
})

// A redirect carries only answered questions. Both kinds of message name
// every event whose text they hold, so a removal empties the whole message.
const tellAnswers = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  redirect?: Redirect,
) {
  const { tx, task } = context
  const questions = yield* tx.query(
    `select number, text, asked, state, answer, closed_by from questions
      where task = $1 and run = $2 and not told
        and ($3 or state = 'answered')
      order by number`,
    [task.id, run, redirect === undefined],
  )
  const numbers = questions.map(({ number }) => Number(number))
  // Why the number in the payload: a removed event holds only its mark, and
  // the message names no removed event.
  const rows = yield* tx.query(
    `select position, type, trust, (payload ->> 'number')::int as number
       from events
      where task = $1
        and type in ('question.asked', 'question.answered', 'question.skipped')
        and jsonb_typeof(payload) = 'object'
        and (payload ->> 'number')::int = any($2::int[])
      order by position`,
    [task.id, numbers],
  )
  // The events that are not removed, by their type and number.
  const events = new Map(
    rows.map((row) => [
      `${row.type}:${row.number}`,
      { position: Number(row.position), trust: row.trust as Trust },
    ]),
  )
  const person = (text: string): PromptText => ({ text, trust: 'person' })
  const texts: Array<PromptText> = redirect
    ? []
    : [
        person(
          'None of your questions is open now. Decide a skipped question yourself.',
        ),
      ]
  const named: Array<number> = []
  for (const question of questions) {
    const number = Number(question.number)
    const by = question.closed_by as Actor
    const asked =
      question.text === '' ? undefined : events.get(`question.asked:${number}`)
    texts.push(
      ...retoldQuestion(number, asked && String(question.text), question.asked),
    )
    if (asked !== undefined) named.push(asked.position)
    if (question.state === 'skipped') {
      const skipped = events.get(`question.skipped:${number}`)
      texts.push(retoldSkip(by, skipped?.trust ?? 'external'))
      continue
    }
    const answered =
      question.answer === ''
        ? undefined
        : events.get(`question.answered:${number}`)
    // Why `external` for a removed answer: this read has no event to give
    // the level of the name, and the writer can choose the name.
    texts.push(
      ...retoldAnswer(
        by,
        answered?.trust ?? 'external',
        answered && String(question.answer),
      ),
    )
    if (answered !== undefined) named.push(answered.position)
  }
  if (redirect) texts.push(...redirect.texts)
  const answers = { events: named.sort((a, b) => a - b), questions: numbers }
  yield* addSteering(
    context,
    run,
    texts,
    redirect
      ? { kind: 'redirect', cursor: redirect.cursor, answers }
      : { kind: 'answers', answers },
  )
})
