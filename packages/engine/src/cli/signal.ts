import { Cause, Effect, Exit, Option, Schema } from 'effect'
import { isId } from '../store/ids.ts'
import { readBody } from './body.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot } from './show.ts'

function unknownOutcome(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `The signal may have been recorded. Check with nigel task tail ${task} before trying again.`,
  }
}

export async function signalTask(
  id: string,
  report: NonNullable<ReturnType<typeof parse>['report']>,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  const { gate, digest, payloadFile } = report
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const source =
        payloadFile === undefined
          ? report.payload
          : yield* Effect.tryPromise({
              try: (signal) => readBody(payloadFile, { ...io, signal }),
              catch: (cause) => ({
                code: 'read_failed',
                message:
                  (cause as NodeJS.ErrnoException)?.code ===
                  'ERR_ENCODING_INVALID_ENCODED_DATA'
                    ? 'The signal payload is not valid UTF-8.'
                    : payloadFile === '-'
                      ? 'Cannot read the signal payload from standard input.'
                      : 'Cannot read the signal payload file. Check the path and permissions.',
              }),
            })
      const payload = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Json),
      )(source).pipe(
        Effect.mapError(() => ({
          code: 'usage',
          message: 'Provide a valid JSON payload.',
        })),
      )
      const client = yield* configuredClient(io.env ?? {})
      const task = isId('tsk', id) ? id : (yield* snapshot(client, id)).id
      const reply = yield* client
        .signalGate(
          task,
          gate,
          { digest, payload, board: 'cli', shown: 'none' },
          () => {
            submitting = task
          },
        )
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError')
              return unknownOutcome(task)
            if (error._tag === 'ApiError') {
              const { code, field, committed } = error.error
              if (code === 'secret_in_input' || code === 'possible_secret')
                return {
                  code,
                  field: field === 'payload' ? field : undefined,
                  message: 'Remove secrets from the signal payload.',
                }
              if (
                [
                  'digest_mismatch',
                  'digest_missing',
                  'invalid_state',
                  'not_open',
                  'task_ended',
                  'invalid_input',
                  'body_too_large',
                  'masking_unavailable',
                ].includes(code)
              )
                return {
                  code,
                  field:
                    field && ['gate', 'digest', 'payload'].includes(field)
                      ? field
                      : undefined,
                  committed:
                    committed?.type === 'gate.refused' &&
                    typeof committed.cursor === 'string'
                      ? {
                          type: committed.type,
                          cursor: client.redact(committed.cursor),
                        }
                      : committed?.counted === true
                        ? { counted: true }
                        : undefined,
                  message:
                    code === 'digest_mismatch' || code === 'not_open'
                      ? `The opening is no longer current. Inspect it with nigel task show ${task}.`
                      : `Signal refused. Check the payload and inspect the opening with nigel task show ${task}.`,
                }
            }
            const fault = readFault(error)
            return fault.code === 'refused'
              ? {
                  code: fault.code,
                  message: `Signal refused. Inspect the opening with nigel task show ${task}.`,
                }
              : fault
          }),
        )
      if (
        reply.head.task !== task ||
        !/^[a-zA-Z0-9_.:-]+$/u.test(reply.head.cursor)
      )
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
        : {
            code: stopped ? 'interrupted' : 'failed',
            message: 'No signal sent.',
          },
    )
    if (error.code === 'usage') return usage(error.message)
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const { head, cursor, masking } = result.value
  if (json) io.stdout(jsonLine({ id: head.task, gate, ...result.value }))
  else {
    io.stdout(
      `${out.success} Recorded signal for ${gate} on ${head.task} at ${out.dim(summary(cursor))}`,
    )
    if (masking) io.stdout(out.masked(masking.replacements))
    io.stdout(`  Receipt: ${head.cursor}:${head.hash}`)
    io.stdout(
      `  ${out.command(`nigel task verify ${head.task} --head ${head.cursor}:${head.hash}`)}`,
    )
  }
  return 0
}
