import { Effect, Exit } from 'effect'
import type { TaskFilters } from '../engine/inspection.ts'
import { configuredClient, readFault, reportReadFailure } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

export async function listTasks(
  filters: typeof TaskFilters.Type,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* client.listTasks(filters).pipe(
        Effect.mapError((error) => {
          if (error._tag === 'ApiError' && error.status === 404)
            return {
              code: 'incompatible_reply',
              message:
                'Task listing is unavailable. Check the server address and version.',
            }
          return readFault(error)
        }),
      )
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result))
    return reportReadFailure(
      result.cause,
      io,
      json,
      err,
      'Task list interrupted.',
    )
  const { tasks } = result.value
  if (json) io.stdout(jsonLine(result.value))
  else if (!tasks.length) io.stdout('No tasks.')
  else {
    const ref = Math.max(4, ...tasks.map((t) => t.reference.length))
    const state = Math.max(5, ...tasks.map((t) => t.state.length))
    const stage = Math.max(5, ...tasks.map((t) => t.stage?.length ?? 0))
    const header = `${'Task'.padEnd(ref)}  ${'State'.padEnd(state)}  ${'Stage'.padEnd(stage)}  Title`
    const lines = [out.heading(header)]
    for (const task of tasks) {
      const reference =
        out.command(summary(task.reference)) +
        ' '.repeat(ref - task.reference.length)
      const current = summary(task.stage ?? '-').padEnd(stage)
      const title = out.quoteAt(task.title, ref + state + stage + 4)
      lines.push(
        `${reference}  ${task.state.padEnd(state)}  ${current}${title}`,
      )
    }
    io.stdout(lines.join('\n'))
  }
  return 0
}
