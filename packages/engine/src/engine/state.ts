// Where a task stands in its process, as the walk reads and changes it (see
// Where a task stands in the spec of #5).

import { Effect } from 'effect'
import type { Statements } from '../store/database.ts'
import type { TaskState } from '../store/task.ts'

/** What became of a stage in the current round. */
export type Verdict = 'passed' | 'skipped' | 'not_passed'

/** Why a task needs a decision. */
export type DecisionReason =
  | 'not_passed'
  | 'stopped'
  | 'max_visits'
  | 'expression_error'
  | 'budget_time'
  | 'needed_task_cancelled'
  | 'engine_fault'
  | `run_failed:${string}`

export interface ProcessState {
  /** The state of the task, as the change left it so far. */
  state: TaskState
  /** The stage at which the task stands, or nothing before its first. */
  stage: string | undefined
  /** The stage at which its course begins. */
  course: string | undefined
  visits: Readonly<Record<string, number>>
  verdicts: Readonly<Record<string, Verdict>>
  /** The round of each loop that the task entered. */
  rounds: Readonly<Record<string, number>>
  results: Readonly<Record<string, unknown>>
  activeMs: number
  /** The limit of the active time that a raise set, in milliseconds. */
  timeLimitMs: number | undefined
}

/** The state of a task in its process, as its row holds it. */
export const readState = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
) {
  const [row] = yield* tx.query(
    `select state, stage, course, visits, verdicts, rounds, results, active_ms,
            time_limit_ms
       from tasks
      where id = $1`,
    [task],
  )
  return {
    state: String(row?.state) as TaskState,
    stage: row?.stage === null ? undefined : String(row?.stage),
    course: row?.course === null ? undefined : String(row?.course),
    visits: (row?.visits ?? {}) as ProcessState['visits'],
    verdicts: (row?.verdicts ?? {}) as ProcessState['verdicts'],
    rounds: (row?.rounds ?? {}) as ProcessState['rounds'],
    results: (row?.results ?? {}) as ProcessState['results'],
    activeMs: Number(row?.active_ms ?? 0),
    timeLimitMs:
      row?.time_limit_ms === null || row?.time_limit_ms === undefined
        ? undefined
        : Number(row.time_limit_ms),
  } satisfies ProcessState
})

/**
 * The value of a map of the state by the name of a stage. Why `hasOwn`: a
 * stage can be named like a member of every object, such as `constructor`.
 */
export function byStage<T>(
  map: Readonly<Record<string, T>>,
  stage: string,
): T | undefined {
  return Object.hasOwn(map, stage) ? map[stage] : undefined
}
