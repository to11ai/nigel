// Where a task stands in its process, as the walk reads and changes it.

import { Effect } from 'effect'
import type { Project } from '../definition/project.ts'
import type { Statements } from '../store/database.ts'
import type { TaskState } from '../store/task.ts'
import type { KeptCopy } from '../store/with-task.ts'

/** What became of a stage in the current round. */
export type Verdict = 'passed' | 'skipped' | 'not_passed'

/** Why a task needs a decision. */
export type DecisionReason =
  | 'not_passed'
  | 'stopped'
  | 'max_visits'
  | 'expression_error'
  | 'file_fault'
  | 'recovery_blocked'
  | 'removed_content'
  | 'prompt_too_large'
  | 'gate_expired'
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
  /** The copies that removals emptied, in their order. */
  emptied: ReadonlyArray<KeptCopy>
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
    `select state, stage, course, visits, verdicts, rounds, results, emptied,
            active_ms, time_limit_ms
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
    emptied: (row?.emptied ?? []) as ProcessState['emptied'],
    activeMs: Number(row?.active_ms ?? 0),
    timeLimitMs:
      row?.time_limit_ms === null || row?.time_limit_ms === undefined
        ? undefined
        : Number(row.time_limit_ms),
  } satisfies ProcessState
})

/**
 * What is left of the limit of the active time of the task, in milliseconds,
 * after `moreMs` more: the limit is what a raise set, or else
 * `budget.duration` of the project. Nothing when the task has no limit, and
 * 0 or less when it is used up.
 */
export const timeLeft = (
  state: Pick<ProcessState, 'activeMs' | 'timeLimitMs'>,
  project: Pick<Project, 'budget'>,
  moreMs = 0,
) => {
  const limit = state.timeLimitMs ?? project.budget.duration
  return limit === undefined ? undefined : limit - state.activeMs - moreMs
}

/**
 * The stages whose result a removal emptied and no move has decided yet. An
 * expression that reads one of them cannot be evaluated.
 */
export const undecidedResults = (state: ProcessState): ReadonlyArray<string> =>
  state.emptied.flatMap((copy) =>
    copy.what === 'result' && copy.decided !== true ? [copy.stage] : [],
  )

/** Whether a move decides this copy: a removed title, body or result. */
export const isDecidable = (
  copy: KeptCopy,
): copy is Extract<KeptCopy, { readonly what: 'title' | 'body' | 'result' }> =>
  copy.what === 'title' || copy.what === 'body' || copy.what === 'result'

/**
 * The copies that removals emptied, with each removed title, body and
 * result decided, as a move leaves them.
 */
export const decideAll = (emptied: ReadonlyArray<KeptCopy>) =>
  emptied.map(
    (copy): KeptCopy => (isDecidable(copy) ? { ...copy, decided: true } : copy),
  )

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

/**
 * The key of one opening of a gate, `<gate>:<entry>`: the key of its timer,
 * and of the gate in the fold.
 */
export const gateKey = (gate: string, entry: number) => `${gate}:${entry}`

/**
 * The result of a gate that a person answered, as expressions read it: of
 * an approval `approved` and `rejected`, each true or false, and of a signal
 * gate `payload`, the payload that was sent.
 */
export const gateResult = (
  state: 'approved' | 'rejected' | 'received',
  payload: unknown,
) =>
  state === 'received'
    ? { payload }
    : { approved: state === 'approved', rejected: state === 'rejected' }
