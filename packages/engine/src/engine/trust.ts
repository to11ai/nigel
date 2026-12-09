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

/**
 * The trust level of what an expression reads of a task: the lowest level of
 * its reads. `task.labels` has the level of the writer of the task, and
 * `task.results.<stage>` the level of that result. A read of `task.results`
 * without a stage, or of a stage that only the evaluation knows, has the
 * lowest level of all results. A count of `task.visits`
 * has the level `person`, because the engine keeps it.
 */
export function readTrust(
  reads: ReadonlyArray<ExpressionRead>,
  texts: TextTrust,
): Trust {
  const all = Object.values(texts.results)
  return lowest(
    reads.flatMap(({ variable, steps, scoped }): ReadonlyArray<Trust> => {
      if (scoped || variable !== 'task') return []
      const [first, second] = steps
      // A read of the whole task, or of a member that only the evaluation
      // knows, can read each of them.
      if (first?.kind !== 'field') return [texts.labels, ...all]
      if (first.name === 'labels') return [texts.labels]
      if (first.name !== 'results') return []
      if (second?.kind !== 'field') return all
      return Object.hasOwn(texts.results, second.name)
        ? [texts.results[second.name] as Trust]
        : []
    }),
  )
}
