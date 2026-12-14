import { Cause, Effect, Exit, Option } from 'effect'
import type { Observation } from '../api/contract.ts'
import { configuredClient, readFault } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

const status = {
  finished: 0,
  cancelled: 2,
  needs_decision: 3,
  waiting: 4,
  open: 5,
  blocked: 5,
}

function nextAction({ state, reason, waitsFor }: typeof Observation.Type) {
  switch (state) {
    case 'open':
    case 'blocked':
      return 'Run task wait again to keep waiting.'
    case 'needs_decision':
      if (reason === 'budget_time')
        return 'The owner can raise the task time limit or cancel the task.'
      if (reason === 'run_failed:outcome_unknown')
        return 'The owner should check the outside system before retrying.'
      return 'The owner should review the failure before choosing how to continue.'
    case 'waiting': {
      const actions = []
      if (waitsFor?.questions.length)
        actions.push(
          `The owner can answer questions: ${waitsFor.questions.join(', ')}.`,
        )
      if (waitsFor?.gates.length)
        actions.push(
          `The gate owner should review the open gates: ${waitsFor.gates.join(', ')}.`,
        )
      return actions.join(' ') || 'The owner should check what the task needs.'
    }
    default:
      return null
  }
}

export async function waitForTask(
  id: string,
  timeout: number | undefined,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* client.wait(id, timeout).pipe(Effect.mapError(readFault))
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = stopped
      ? {
          code: 'interrupted',
          message: 'Wait interrupted. The task was not cancelled.',
        }
      : Option.getOrElse(Cause.findErrorOption(result.cause), () => ({
          code: 'failed',
          message: 'Wait failed. Check the server.',
        }))
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const observation = result.value
  const { state, reason } = observation
  const code = status[state]
  const next = nextAction(observation)
  if (json)
    io.stdout(jsonLine({ id, ...observation, timedOut: code === 5, next }))
  else {
    const mark = code === 0 ? out.success : out.attention
    const lines = [
      `${mark} ${summary(id)} ${state}${code === 5 ? ' (timeout)' : ''}`,
    ]
    if (reason) lines.push(`  Reason: ${summary(reason)}`)
    if (next) lines.push(`  ${summary(next)}`)
    io.stdout(lines.join('\n'))
  }
  return code
}
