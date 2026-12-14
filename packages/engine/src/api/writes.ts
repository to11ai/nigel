import { Effect, Result } from 'effect'
import type { Context } from 'hono'
import { commentTask } from '../engine/comment.ts'
import { answerQuestion, skipQuestion } from '../engine/questions.ts'
import { redirectTask } from '../engine/redirect.ts'
import { Admission } from '../runs/admission.ts'
import { Database } from '../store/database.ts'
import type { Actor } from '../store/event.ts'
import { findTask } from '../store/task.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import type { ContentCheck } from './content.ts'
import { Comment, Steering, type SteeringText } from './contract.ts'

export interface WriteOptions {
  readonly user: Pick<Actor, 'id' | 'name'>
  readonly admission: Admission['Service']
  readonly clock: TransactionClock['Service']
  readonly content: ContentCheck['Service']
}

type Input =
  | { action: 'skip' }
  | ({ action: 'comment' | 'redirect' | 'answer' } & typeof SteeringText.Type)

export async function steer(
  c: Context,
  database: Database['Service'],
  writes: WriteOptions | undefined,
  input: Input,
): Promise<Response> {
  const field = new URL(c.req.url).searchParams.keys().next().value
  const invalid = (field: string) =>
    c.json(
      {
        error: {
          code: 'invalid_input',
          message: 'Invalid request field.',
          field: field.replaceAll('\u0000', '\ufffd'),
        },
      },
      422,
    )
  if (field !== undefined) return invalid(field)
  const unavailable = () =>
    c.json(
      { error: { code: 'unavailable', message: 'Writes are unavailable.' } },
      503,
    )
  if (!writes) return unavailable()
  // Only a successful transaction body can reach COMMIT. A lost connection
  // during lookup, checkout or the body itself leaves no change to recover.
  let committing = false
  const tracked = Database.of({
    query: database.query,
    transaction: (body) =>
      database.transaction((tx) =>
        body(tx).pipe(
          Effect.tap(
            Effect.sync(() => {
              committing = true
            }),
          ),
        ),
      ),
  })
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const task = yield* findTask(database, c.req.param('id') ?? '')
      const by = {
        task,
        actor: { ...writes.user, kind: 'user' },
        writer: 'person',
      } as const
      const number = c.req.param('number') ?? ''
      const question = /^[1-9]\d{0,9}$/.test(number) ? Number(number) : 0
      if (input.action === 'skip') {
        const reply = yield* skipQuestion({ ...by, question })
        if ('refused' in reply)
          return c.json(
            {
              error: {
                code: reply.refused,
                message: 'Question is no longer open.',
                details: { state: reply.state, by: reply.by },
              },
            },
            409,
          )
        return c.json(Steering.make({ cursor: reply.cursor, head: reply.head }))
      }
      const { content, masking } = yield* writes.content.check(
        { text: input.text },
        input.keepPossibleSecrets,
      )
      if (content.text === undefined)
        return yield* Effect.die('Missing checked text')
      const message = { ...by, text: content.text }
      const warning = masking && { masking }
      if (input.action === 'comment')
        return c.json(
          Comment.make({ ...(yield* commentTask(message)), ...warning }),
        )
      if (input.action === 'redirect')
        return c.json(
          Steering.make({ ...(yield* redirectTask(message)), ...warning }),
        )
      const reply = yield* answerQuestion({ ...message, question })
      if ('refused' in reply)
        return c.json(
          {
            error: {
              code: reply.refused,
              message: 'Question is no longer open. Answer saved as a comment.',
              details: { state: reply.state, by: reply.by },
              committed: {
                type: 'comment.added',
                ...reply.comment,
                ...warning,
              },
            },
          },
          409,
        )
      return c.json(
        Steering.make({ cursor: reply.cursor, head: reply.head, ...warning }),
      )
    }).pipe(
      Effect.provideService(Database, tracked),
      Effect.provideService(Admission, writes.admission),
      Effect.provideService(TransactionClock, writes.clock),
      Effect.result,
    ),
  )
  if (Result.isSuccess(result)) return result.success
  const error = result.failure
  switch (error._tag) {
    case 'NoAnswerError':
      return committing
        ? c.json(
            {
              error: {
                code: 'outcome_unknown',
                message: 'The change may have committed.',
              },
            },
            503,
          )
        : unavailable()
    case 'RedirectRefusedError':
      return c.json(
        { error: { code: error.why, message: 'No live agent run.' } },
        409,
      )
    case 'NotFoundError':
      return c.json(
        { error: { code: 'not_found', message: 'Task not found.' } },
        404,
      )
    case 'TaskRefusedError':
      return error.input === 'state'
        ? c.json(
            { error: { code: 'task_ended', message: 'Task has ended.' } },
            409,
          )
        : invalid(error.input)
    case 'ContentError':
      if (error.code === 'invalid_input') return invalid('text')
      return c.json(
        {
          error: {
            code: error.code,
            field: error.field,
            message: error.message,
          },
        },
        error.status,
      )
    default:
      return c.json(
        { error: { code: 'internal', message: 'Internal API error.' } },
        500,
      )
  }
}
