import { Effect, Schema } from 'effect'
import { Database } from '../store/database.ts'
import { Name } from '../store/input.ts'
import type { TaskContext } from '../store/with-task.ts'

export const AttemptReport = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The active time of the whole attempt in milliseconds. */
  activeMs: Schema.Number,
  pending: Schema.optionalKey(
    Schema.Literals(['termination', 'cleanup', 'both']),
  ),
})

/**
 * Claims to inspect on restart, including those a change ended before
 * confirmation. Read both sides of the handoff in one database snapshot.
 */
export const outstandingExecutions = Effect.gen(function* () {
  const rows = yield* (yield* Database).query(
    `select task, id as run, attempt, provider, true as held,
            true as termination_pending, true as cleanup_pending
       from runs where holder is not null
     union all
     select r.task, e.run, e.attempt, r.provider, false,
            e.termination_pending, e.cleanup_pending
       from unresolved_executions e join runs r on r.id = e.run
     order by task, run, attempt`,
  )
  return rows.map((row) => ({
    task: String(row.task),
    run: String(row.run),
    attempt: Number(row.attempt),
    provider: String(row.provider),
    held: Boolean(row.held),
    terminationPending: Boolean(row.termination_pending),
    cleanupPending: Boolean(row.cleanup_pending),
  }))
})

/** Called under the task and run locks when the attempt loses its holder. */
export const retainExecution = (
  context: TaskContext,
  run: string,
  attempt: number,
  pending: typeof AttemptReport.Type.pending,
) => {
  context.endExecution(
    pending === undefined || pending === 'cleanup'
      ? { run, attempt }
      : undefined,
  )
  if (pending === undefined) return Effect.void
  return context.tx.query(
    `insert into unresolved_executions
           (run, attempt, termination_pending, cleanup_pending)
         values ($1, $2, $3, $4)`,
    [run, attempt, pending !== 'cleanup', pending !== 'termination'],
  )
}
