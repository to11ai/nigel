import type { ReadDefinition } from '../parse.ts'
import type { Problem } from '../problem.ts'
import { didYouMean, listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import {
  type GraphStage,
  type Level,
  type Need,
  type ProcessGraph,
  processGraph,
  type Unchecked,
} from './graph.ts'
import { writtenSubject } from './subject.ts'

const file = 'project.yaml'

// The shape of the process: every `needs` names a stage of its own level,
// nothing forms a cycle, every stage can start, and no two stages could run
// at the same time.
export const shape: CrossCheck = ({ read }) => {
  const graph = processGraph(read)
  const problems: Array<Problem> = []

  for (const stage of graph.stages) {
    const first = graph.stage(stage.name)
    if (first === undefined || first === stage) continue
    problems.push({
      level: 'error',
      code: 'stage_twice',
      file,
      path: stage.path,
      message: `the name ${quoted(stage.name)} is given to a stage at ${first.path} already; a name of a stage comes once in the process`,
    })
  }

  for (const level of graph.levels) {
    if (level.stages.length > 0 || read.notRead(file, level.path)) continue
    problems.push({
      level: 'error',
      code: 'no_stages',
      file,
      path: level.path,
      message: `${levelName(level)} holds no stage`,
    })
  }

  for (const stage of graph.stages) {
    for (const need of stage.needs ?? []) {
      if (need.stage !== undefined) {
        if (need.stage.level !== stage.level) {
          problems.push(outsideLoop(stage, need, need.stage))
        }
        continue
      }
      if (need.notRead) continue
      problems.push(
        withHint(
          {
            level: 'error',
            code: 'unknown_stage',
            file,
            path: need.path,
            message: `${quoted(stage.name)} needs ${quoted(need.name)}, and no stage has this name`,
          },
          didYouMean(
            need.name,
            stage.level.stages.map(({ name }) => name),
          ),
        ),
      )
    }
  }

  // A start of a process that holds no stage only follows from no_stages.
  const topNames = (graph.top?.stages ?? []).map(({ name }) => name)
  for (const start of graph.starts) {
    if (start.stage !== undefined || start.notRead) continue
    if (topNames.length === 0) continue
    problems.push(
      withHint(
        {
          level: 'error',
          code: 'unknown_stage',
          file: start.file,
          path: start.path,
          message: `the start ${quoted(start.name)} names no stage`,
        },
        didYouMean(start.name, topNames),
      ),
    )
  }

  // A start names a stage of the top of the process that needs nothing.
  for (const start of graph.starts) {
    const named = start.stage
    if (named === undefined) continue
    const rule =
      'a start names a stage of the top of the process that needs nothing'
    const [loop] = named.loops.slice(-1)
    if (loop !== undefined) {
      problems.push({
        level: 'error',
        code: 'start_needs',
        file: start.file,
        path: start.path,
        message: `the start ${quoted(start.name)} names a stage inside the loop ${quoted(loop.name)}; ${rule}`,
        hint: `Name the loop ${quoted(loop.name)}, which holds it.`,
      })
    } else if (named.needs !== undefined && named.needs.length > 0) {
      const needs = listed(
        named.needs.map(({ name }) => quoted(name)),
        'and',
      )
      problems.push({
        level: 'error',
        code: 'start_needs',
        file: start.file,
        path: start.path,
        message: `the start ${quoted(start.name)} names a stage that needs ${needs}; ${rule}`,
      })
    }
  }

  // A stage of the top that needs nothing and that no start names.
  if (graph.startsKnown && graph.starts.every(({ notRead }) => !notRead)) {
    const named = new Set(graph.starts.map(({ stage }) => stage))
    for (const stage of graph.top?.stages ?? []) {
      if (stage.needs?.length !== 0 || named.has(stage)) continue
      problems.push({
        level: 'warning',
        code: 'start_by_hand',
        file,
        path: stage.path,
        message: `no start names ${quoted(stage.name)}, which needs nothing, so a task reaches it only with --start or by a move`,
      })
    }
  }

  for (const stage of graph.stages) {
    const problem = approvalNeeds(read, graph, stage)
    if (problem !== undefined) problems.push(problem)
  }

  for (const level of graph.levels) {
    if (level.unchecked === undefined) {
      problems.push(...order(graph, level))
    }
  }

  for (const level of graph.levels) {
    for (const cycle of level.cycles) {
      const [first] = cycle
      if (first === undefined) continue
      problems.push({
        level: 'error',
        code: 'needs_cycle',
        file,
        path: `${first.path}/needs`,
        message: `the "needs" of ${listed(
          cycle.map(({ name }) => quoted(name)),
          'and',
        )} form a cycle`,
      })
    }
    if (level.unchecked !== undefined) {
      problems.push(shapeUnchecked(level))
    }
  }
  return problems
}

// The order of the stages of a level was not checked, because of the first
// fault that keeps it from being known.
function shapeUnchecked(level: Level): Problem {
  const { stage, code, need } = level.unchecked as Unchecked
  const of = `the order of the stages of ${levelName(level)} was not checked`
  const because =
    code !== 'not_read'
      ? `because of the error ${code} in the "needs" of ${quoted(stage.name)}; run again when it is gone`
      : need === undefined
        ? `because the "needs" of ${quoted(stage.name)} was not read; run again when the error there is gone`
        : `because ${quoted(stage.name)} needs ${quoted(need.name)}, which was not read; run again when the error there is gone`
  return {
    level: 'unchecked',
    code: 'shape_unchecked',
    file,
    path: level.path,
    message: `${of}, ${because}`,
  }
}

// The checks of the order of a level whose order is known. On the top of
// the process a task has one start, so no stage follows from two stages
// that need nothing, and every pair of the stages that follow from one of
// them is in order. Inside a loop every pair is in order.
function order(graph: ProcessGraph, level: Level): ReadonlyArray<Problem> {
  const problems: Array<Problem> = []
  const before = (later: GraphStage, earlier: GraphStage) =>
    later === earlier || graph.followsFrom(later, earlier) === true
  const groups: Array<ReadonlyArray<GraphStage>> = []
  if (level.loop === undefined) {
    const roots = level.stages.filter(({ needs }) => needs?.length === 0)
    for (const [index, one] of roots.entries()) {
      for (const two of roots.slice(index + 1)) {
        for (const stage of level.stages) {
          const meets = (at: GraphStage) => before(at, one) && before(at, two)
          if (!meets(stage)) continue
          // The first stage in which the two meet: none that it needs
          // follows from both.
          const earlier = (stage.needs ?? []).some(
            (need) => need.stage !== undefined && meets(need.stage),
          )
          if (earlier) continue
          problems.push({
            level: 'error',
            code: 'needs_other_start',
            file,
            path: `${stage.path}/needs`,
            message: `${quoted(stage.name)} follows from ${quoted(one.name)} and from ${quoted(two.name)}, which both need nothing; a task has one start and never runs both`,
          })
        }
      }
    }
    for (const root of roots) {
      groups.push(level.stages.filter((stage) => before(stage, root)))
    }
  } else {
    groups.push(level.stages)
  }

  // One problem at each stage that nothing orders with an earlier one of
  // the file.
  const reported = new Set<GraphStage>()
  for (const group of groups) {
    for (const [index, stage] of group.entries()) {
      if (reported.has(stage)) continue
      const apart = group
        .slice(0, index)
        .find((earlier) => !before(stage, earlier) && !before(earlier, stage))
      if (apart === undefined) continue
      reported.add(stage)
      problems.push({
        level: 'error',
        code: 'parallel_stages',
        file,
        path: stage.path,
        message: `nothing orders ${quoted(stage.name)} and ${quoted(apart.name)}, and 0.1 runs one stage of a task at a time`,
        hint: `Add ${quoted(apart.name)} to the "needs" of ${quoted(stage.name)}, or ${quoted(stage.name)} to the "needs" of ${quoted(apart.name)}.`,
      })
    }
  }
  return problems
}

// An approval without `subject` asks about the result of the one stage that
// it needs, and a loop has no result of its own.
function approvalNeeds(
  read: ReadDefinition,
  graph: ProcessGraph,
  approval: GraphStage,
): Problem | undefined {
  const { name, stage, path, needs } = approval
  if (stage.kind !== 'approval' || needs === undefined) return undefined
  if (
    writtenSubject(approval) !== undefined ||
    read.notRead(file, `${path}/approval/subject`)
  ) {
    return undefined
  }
  const problem = {
    level: 'error',
    code: 'approval_needs',
    file,
    path: `${path}/needs`,
  } as const
  const [need] = needs
  if (needs.length !== 1 || need === undefined) {
    const count = needs.length === 0 ? 'no stage' : `${needs.length} stages`
    return {
      ...problem,
      message: `${quoted(name)} is an approval without "subject" and needs ${count}; it asks about the result of the one stage that it needs`,
      hint: `Let ${quoted(name)} need one stage, or name the result with "subject".`,
    }
  }
  const loop = need.stage
  if (loop?.stage.kind !== 'loop') return undefined
  // The example names the last stage inside the loop whose result a person
  // should see: an action stage, and not a gate.
  const last = graph.levels
    .find((level) => level.loop === loop)
    ?.stages.findLast(
      ({ stage }) => stage.kind === 'agent' || stage.kind === 'run',
    )
  return {
    ...problem,
    message: `${quoted(name)} is an approval without "subject" and needs the loop ${quoted(loop.name)}, which has no result of its own`,
    hint:
      last === undefined
        ? 'Name the result with "subject", such as subject: task.results.<stage inside the loop>.'
        : `Name the result with "subject", such as subject: task.results.${last.name}.`,
  }
}

// A `needs` that names a stage of another level. From outside a loop into
// it, the stage needs the loop. From inside a loop out of it, what the
// whole loop waits for stands in the `needs` of the loop.
function outsideLoop(
  stage: GraphStage,
  need: Need,
  named: GraphStage,
): Problem {
  const into = named.loops.find((loop) => loop.level === stage.level)
  const problem = {
    level: 'error',
    code: 'need_outside_loop',
    file,
    path: need.path,
  } as const
  if (into !== undefined) {
    return {
      ...problem,
      message: `${quoted(stage.name)} needs ${quoted(need.name)}, which stands inside the loop ${quoted(into.name)}`,
      hint: `A stage outside a loop needs the loop and not a stage inside it: write ${quoted(into.name)} in place of ${quoted(need.name)}.`,
    }
  }
  const loop = stage.level.loop?.name
  return {
    ...problem,
    message: `${quoted(stage.name)} needs ${quoted(need.name)}, which stands outside the loop ${quoted(loop)}`,
    hint: `A stage inside a loop names stages of the same loop. What the whole loop waits for stands in the "needs" of ${quoted(loop)}.`,
  }
}

// A level as a message names it.
function levelName(level: Level): string {
  return level.loop === undefined
    ? 'the process'
    : `the loop ${quoted(level.loop.name)}`
}

function withHint(problem: Problem, hint: string | undefined): Problem {
  return hint === undefined ? problem : { ...problem, hint }
}
