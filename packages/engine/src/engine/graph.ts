// The graph of the process of a definition snapshot. It comes from the code
// that checks a definition, so the engine walks the graph that
// `nigel validate` checked, and no second builder exists.

import { Result } from 'effect'
import {
  type GraphStage,
  isStart,
  type ProcessGraph,
  processGraph,
} from '../definition/checks/graph.ts'
import type { Snapshot } from '../store/snapshots.ts'

/** The graph of the process of a snapshot, built once for each snapshot. */
export const graphOf = (snapshot: Snapshot): ProcessGraph =>
  processGraph(snapshot.read)

/**
 * The stage of the top of the process that a task can start at, by its name.
 * A name that is no start gives the names of the starts that exist, in the
 * order of the file.
 */
export function startNamed(
  graph: ProcessGraph,
  name: string,
): Result.Result<GraphStage, ReadonlyArray<string>> {
  const starts = (graph.top?.stages ?? []).filter(isStart)
  const stage = starts.find((start) => start.name === name)
  return stage === undefined
    ? Result.fail(starts.map((start) => start.name))
    : Result.succeed(stage)
}
