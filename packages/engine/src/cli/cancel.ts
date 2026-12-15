import { Cause, Effect, Exit, Option } from 'effect'
import { configuredClient, readFault } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

const refusals = new Map([
  ['invalid_state', 'Check whether the task has ended.'],
  ['body_too_large', 'Shorten the comment.'],
  ['invalid_input', 'Check the comment.'],
  ['possible_secret', 'Remove the possible secret from the comment.'],
  [
    'masking_unavailable',
    'The server cannot check the comment for secrets. Check the server configuration.',
  ],
])

export async function cancelTask(
  id: string,
  comment: string | undefined,
  yes: boolean,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const { head } = yield* client
        .wait(id, 0)
        .pipe(Effect.mapError(readFault))
      const task = head.task
      if (!yes && io.readLine) {
        io.stdout(
          `${out.attention} Task ${task} cannot resume after cancellation.`,
        )
        for (;;) {
          io.stdout(`${out.command('?')} Cancel task ${summary(id)}? (y/N)`)
          const line = yield* Effect.promise(io.readLine)
          const answer = line?.trim().toLowerCase()
          if (answer === 'y' || answer === 'yes') break
          if (!answer || answer === 'n' || answer === 'no')
            return yield* Effect.fail({
              code: 'declined',
              message: 'Cancellation declined. No change sent.',
            })
        }
      }
      const reply = yield* client
        .cancel(task, comment === undefined ? {} : { comment }, () => {
          submitting = task
        })
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError')
              return unknownOutcome(task)
            if (error._tag === 'ApiError') {
              const { code, field } = error.error
              const advice = refusals.get(code)
              if (advice)
                return {
                  code,
                  field: field === 'comment' ? field : undefined,
                  message: `Cannot cancel ${task}. ${advice}`,
                }
            }
            const fault = readFault(error)
            return fault.code === 'refused'
              ? {
                  code: 'refused',
                  message:
                    'The server refused cancellation. Check the server configuration.',
                }
              : fault
          }),
        )
      if (reply.head.task !== task)
        return yield* Effect.fail(unknownOutcome(task))
      return reply
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      submitting
        ? unknownOutcome(submitting)
        : stopped
          ? {
              code: 'interrupted',
              message: 'Cancellation interrupted. No change sent.',
            }
          : { code: 'failed', message: 'Cancellation failed. No change sent.' },
    )
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const reply = result.value
  if (json) io.stdout(jsonLine({ id, state: 'cancelled', ...reply }))
  else {
    io.stdout(`${out.success} Cancelled ${reply.head.task}`)
    if (reply.masking)
      io.stdout(
        `  Masked values: ${reply.masking.replacements.toLocaleString('en-US')}`,
      )
  }
  return 0
}

function unknownOutcome(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `Cancellation may have committed. Check with nigel task wait ${task} --timeout 1s before trying again.`,
  }
}
