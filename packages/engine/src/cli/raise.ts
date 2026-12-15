import { Cause, Effect, Exit, Option } from 'effect'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer } from './render.ts'
import type { CliIo } from './run.ts'
import { budgetDuration, snapshot } from './show.ts'
import { tailTask } from './tail.ts'

function unknownOutcome(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `The limit may have changed. Check with nigel task show ${task} before trying again.`,
  }
}

export async function raiseTask(
  id: string,
  durationMs: number,
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const { flags, comment } = parsed
  const json = flags.has('--json')
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const { id: task } = yield* snapshot(client, id)
      const reply = yield* client
        .raise(
          task,
          { durationMs, ...(comment !== undefined && { comment }) },
          () => {
            submitting = task
          },
        )
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError')
              return unknownOutcome(task)
            if (error._tag === 'ApiError') {
              const { code, field } = error.error
              if (code === 'invalid_input' && field === 'duration_ms')
                return {
                  code,
                  field,
                  message: `The total must exceed active time used. Check with nigel task show ${task}.`,
                }
              if (code === 'invalid_state')
                return {
                  code,
                  message: `Cannot change the limit. Check with nigel task show ${task}.`,
                }
              if (code === 'masking_unavailable')
                return {
                  code,
                  message:
                    'Cannot check the comment for secrets. Check the server configuration.',
                }
              if (
                ['invalid_input', 'body_too_large', 'possible_secret'].includes(
                  code,
                )
              )
                return {
                  code,
                  field: field === 'comment' ? field : undefined,
                  message:
                    'Cannot save the comment. Check its length and remove possible secrets.',
                }
            }
            const fault = readFault(error)
            return fault.code === 'refused'
              ? {
                  code: fault.code,
                  message:
                    'The server refused the limit change. Check the server configuration.',
                }
              : fault
          }),
        )
      const { budget } = reply
      if (
        reply.head.task !== task ||
        !budget ||
        budget.newMs !== durationMs ||
        budget.activeMs < 0 ||
        budget.activeMs >= durationMs
      )
        return yield* Effect.fail(unknownOutcome(task))
      return {
        ...reply,
        budget: { ...budget, remainingMs: durationMs - budget.activeMs },
      }
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      submitting
        ? unknownOutcome(submitting)
        : {
            code: stopped ? 'interrupted' : 'failed',
            message: 'No limit change sent.',
          },
    )
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const reply = result.value
  const { oldMs, newMs, activeMs, remainingMs } = reply.budget
  if (json) io.stdout(jsonLine({ id, ...reply }))
  else {
    const verb = oldMs !== null && newMs > oldMs ? 'Raised' : 'Set'
    io.stdout(
      `${out.success} ${verb} active time limit for ${reply.head.task}: ${oldMs === null ? 'No limit' : budgetDuration(oldMs)} ${io.ascii ? '->' : '→'} ${budgetDuration(newMs)}`,
    )
    io.stdout(
      `  ${budgetDuration(activeMs)} used, ${budgetDuration(remainingMs)} remaining`,
    )
    if (reply.masking)
      io.stdout(
        `  Masked values: ${reply.masking.replacements.toLocaleString('en-US')}`,
      )
    if (flags.has('--follow'))
      return tailTask(
        reply.head.task,
        { ...parsed, after: reply.cursor },
        io,
        out,
        err,
      )
  }
  return 0
}
