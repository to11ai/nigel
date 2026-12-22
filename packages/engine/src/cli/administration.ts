import { Cause, Effect, Exit, Option } from 'effect'
import type { Removal } from '../api/contract.ts'
import { isId } from '../store/ids.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot } from './show.ts'

function unknownOutcome(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `The change may have committed. Check with nigel task tail ${task} -v before trying again.`,
  }
}

const refusals = new Map([
  [
    'invalid_state',
    'The task state does not allow this change. Inspect the task with nigel task show.',
  ],
  ['invalid_input', 'Check the supplied values.'],
  ['invalid_cursor', 'Use an event cursor from this task.'],
  ['unknown_event', 'The thread does not hold this event.'],
  ['already_removed', 'The payload was already removed.'],
  [
    'secret_in_input',
    'Remove secrets from the input. Store them with nigel secret set.',
  ],
  ['body_too_large', 'Shorten the input.'],
  [
    'possible_secret',
    'Remove secrets and store them with nigel secret set. For a false positive, repeat with --keep-possible-secrets.',
  ],
  [
    'masking_unavailable',
    'Cannot check for secrets. Check the server configuration.',
  ],
])

const fields = new Map([
  ['comment', 'Check the length of --comment.'],
  ['result', 'Provide a result matching the failed stage schema.'],
  ['stage', 'Check the stage name and current stage.'],
  ['reason', 'Check the length of --reason.'],
  ['cursor', 'Use an event cursor from this task.'],
])

export async function administer(
  id: string,
  change: NonNullable<ReturnType<typeof parse>['change']>,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const task = isId('tsk', id) ? id : (yield* snapshot(client, id)).id
      const dispatch = () => {
        submitting = task
      }
      const { kind, input } = change
      const write = Effect.gen(function* () {
        if (kind === 'move') return yield* client.move(task, input, dispatch)
        if (kind === 'result')
          return yield* client.handInResult(task, input, dispatch)
        return yield* client.removePayload(task, input, dispatch)
      })
      const reply = yield* Effect.mapError(write, (error) => {
        if (error._tag === 'OutcomeUnknownError') return unknownOutcome(task)
        if (error._tag === 'ApiError') {
          const { code, field } = error.error
          let advice = refusals.get(code)
          if (code === 'invalid_input' && field) {
            advice =
              field === 'comment' && kind === 'move' && !input.comment
                ? 'Closing a gate requires a nonblank --comment.'
                : (fields.get(field) ?? advice)
          }
          if (advice)
            return {
              code,
              field: field && fields.has(field) ? field : undefined,
              message: `Task ${kind} refused for ${task}. ${advice}`,
            }
        }
        const fault = readFault(error)
        return fault.code === 'refused'
          ? { code: 'refused', message: 'The server refused the change.' }
          : fault
      })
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
            message: 'No change sent.',
          },
    )
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const { head, cursor, masking } = result.value
  const target =
    change.kind === 'remove-payload'
      ? { target: change.input.cursor }
      : { stage: change.input.stage }
  if (json) io.stdout(jsonLine({ id: head.task, ...target, ...result.value }))
  else {
    const action =
      change.kind === 'move'
        ? `Moved ${head.task} to ${change.input.stage}`
        : change.kind === 'result'
          ? `Recorded manual result for ${head.task} ${change.input.stage}`
          : `Removed payload ${summary(change.input.cursor)} from ${head.task}`
    io.stdout(`${out.success} ${action} at ${out.dim(summary(cursor))}`)
    if ('removed' in result.value) removalReport(result.value, io)
    else if (result.value.run) io.stdout(`  Run: ${summary(result.value.run)}`)
    io.stdout(
      `  ${out.command(`nigel task verify ${head.task} --head ${head.cursor}:${head.hash}`)}`,
    )
  }
  if (masking) io.stderr(err.masked(masking.replacements))
  return 0
}

function removalReport(report: typeof Removal.Type, io: CliIo) {
  for (const copy of report.emptied) {
    const detail =
      'gate' in copy
        ? `${copy.gate} #${copy.entry}`
        : 'stage' in copy
          ? copy.stage
          : 'run' in copy
            ? copy.run + ('number' in copy ? ` #${copy.number}` : '')
            : 'number' in copy
              ? `#${copy.number}`
              : ''
    io.stdout(`  Emptied: ${copy.what}${detail ? ` ${summary(detail)}` : ''}`)
  }
  io.stdout(
    `  Deleted contents: ${report.deleted.contents.toLocaleString('en-US')}`,
  )
  for (const { run, attempt } of report.deleted.transcripts)
    io.stdout(`  Transcript: ${run} #${attempt}`)
  for (const { run, attempt } of report.prompts)
    io.stdout(`  Prompt: ${run} #${attempt}`)
  for (const run of report.runs) io.stdout(`  Reader: ${run}`)
  for (const { type, cursor } of report.same)
    io.stdout(`  Equal content remains: ${summary(type)} ${summary(cursor)}`)
}
