// The trust level of the texts of a task and of the values that an
// expression reads of them (see Trust levels in
// docs/design/tasks-and-process.md#trust-levels).

import { Effect } from 'effect'
import type { ExpressionRead } from '../definition/expression.ts'
import type { Statements } from '../store/database.ts'
import type { Trust } from '../store/event.ts'

/** The trust level of each text of a task. */
export interface TextTrust {
  /** The title and the body: the level of the writer of the task. */
  readonly title: Trust
  readonly body: Trust
  /** The labels: the level of the writer of the task. */
  readonly labels: Trust
  /** The level of the latest result of each stage that has one, by stage. */
  readonly results: Readonly<Record<string, Trust>>
}

// The levels from the highest to the lowest.
const order: ReadonlyArray<Trust> = ['person', 'agent', 'external']

/** The lowest of the levels, and `person` for none. */
export const lowest = (levels: Iterable<Trust>): Trust => {
  let found: Trust = 'person'
  for (const level of levels) {
    if (order.indexOf(level) > order.indexOf(found)) found = level
  }
  return found
}

/**
 * The trust level of the title, the body, the labels and each result of a task,
 * read from its thread. A result has the level of the event that holds it:
 * the `run.ended` of the run that handed it in, or the `gate.answered` of a
 * decided approval.
 */
export const textTrust = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
) {
  const [created] = yield* tx.query(
    `select trust from events where task = $1 and type = 'task.created'`,
    [task],
  )
  const rows = yield* tx.query(
    `select distinct on (stage) stage, trust
       from (select r.stage, e.trust, e.position
               from events e join runs r on r.id = e.run
              where e.task = $1 and e.type = 'run.ended'
                and r.state = 'succeeded'
             union all
             select e.payload->>'gate', e.trust, e.position
               from events e
              where e.task = $1 and e.type = 'gate.answered') as held
      order by stage, position desc`,
    [task],
  )
  const writer = (created?.trust ?? 'external') as Trust
  return {
    title: writer,
    body: writer,
    labels: writer,
    results: Object.fromEntries(
      rows.map((row) => [String(row.stage), row.trust as Trust]),
    ),
  } satisfies TextTrust
})

/** What a read reaches of the texts of a task. */
export interface TaskReach {
  readonly labels: boolean
  /** No result, the result of one stage, or every result. */
  readonly results: 'none' | 'all' | { readonly stage: string }
}

/**
 * What one read of an expression reaches of the texts of a task, or nothing
 * for a read of no text of a task. A read of `task` as a whole, or of a
 * member that only the evaluation knows, reaches the labels and every
 * result. A read of `task.results` without a stage, or of a stage that only
 * the evaluation knows, such as `task.results[name]`, reaches every result.
 * A count of `task.visits` is no text.
 */
export function reachOf({
  variable,
  steps,
  scoped,
}: ExpressionRead): TaskReach | undefined {
  if (scoped || variable !== 'task') return undefined
  const [first, second] = steps
  if (first?.kind !== 'field') return { labels: true, results: 'all' }
  if (first.name === 'labels') return { labels: true, results: 'none' }
  if (first.name !== 'results') return undefined
  return {
    labels: false,
    results: second?.kind === 'field' ? { stage: second.name } : 'all',
  }
}

/**
 * The trust level of what an expression reads of a task: the lowest level of
 * what its reads reach. `task.labels` has the level of the writer of the
 * task, and a result the level of the event that holds it. A count of
 * `task.visits` has the level `person`, because the engine keeps it.
 */
export function readTrust(
  reads: ReadonlyArray<ExpressionRead>,
  texts: TextTrust,
): Trust {
  return lowest(
    reads.flatMap((read): ReadonlyArray<Trust> => {
      const reach = reachOf(read)
      if (reach === undefined) return []
      const { results } = reach
      return [
        ...(reach.labels ? [texts.labels] : []),
        ...(results === 'none'
          ? []
          : results === 'all'
            ? Object.values(texts.results)
            : Object.hasOwn(texts.results, results.stage)
              ? [texts.results[results.stage] as Trust]
              : []),
      ]
    }),
  )
}
