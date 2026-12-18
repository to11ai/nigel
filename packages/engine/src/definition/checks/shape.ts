import { defaults } from '../../store/defaults.ts'
import type { ReadDefinition } from '../parse.ts'
import { type Problem, withHint } from '../problem.ts'
import { listed, nearWords, quoted } from '../words.ts'
import {
  addBit,
  addBits,
  type Bits,
  eachBit,
  firstBit,
  firstCommonBit,
  hasBit,
  noBits,
  sameBits,
} from './bits.ts'
import type { CrossCheck } from './check.ts'
import {
  type GraphStage,
  isStart,
  type Level,
  type Need,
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

  // The hints for the names of the stages of each level.
  const nearIn = new Map(
    graph.levels.map((level) => [
      level,
      nearWords(level.stages.map(({ name }) => name)),
    ]),
  )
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
          nearIn.get(stage.level)?.(need.name),
        ),
      )
    }
  }

  // A start of a process that holds no stage only follows from no_stages.
  const topNames = (graph.top?.stages ?? []).map(({ name }) => name)
  const nearTop = nearWords(topNames)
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
        nearTop(start.name),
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
      if (!isStart(stage) || named.has(stage)) continue
      problems.push({
        level: 'warning',
        code: 'start_by_hand',
        file,
        path: stage.path,
        message: `no start names ${quoted(stage.name)}, which needs nothing, so a task reaches it only with --start or by a move`,
      })
    }
  }

  // A loop precedes its contents. Only carry a product into them when
  // every max was read and no enclosing loop has already warned.
  const limit = defaults.engine.stageEntries
  const entries = new Map<GraphStage, number>()
  for (const node of graph.stages) {
    const { path, loops } = node
    const max = loopMax(node)
    if (max === undefined) continue
    const outer = loops[0] === undefined ? 1 : entries.get(loops[0])
    if (outer === undefined) continue
    const product = outer * max
    if (product <= limit) {
      entries.set(node, product)
      continue
    }
    const rounds = [node, ...loops]
      .reverse()
      .map((loop) => `${quoted(loop.name)} (${loopMax(loop)})`)
    problems.push({
      level: 'warning',
      code: 'loop_entries',
      file,
      path: `${path}/loop/max`,
      message: `the rounds of ${rounds.join(' × ')} can take a stage past the limit of ${limit} entries per task`,
    })
  }

  // The last stage inside each loop whose result a person should see: an
  // action stage, and not a gate.
  const lastInside = new Map(
    graph.levels.map((level) => [
      level.loop,
      level.stages.findLast(
        ({ stage }) => stage.kind === 'agent' || stage.kind === 'run',
      ),
    ]),
  )
  for (const stage of graph.stages) {
    const problem = approvalNeeds(read, lastInside, stage)
    if (problem !== undefined) problems.push(problem)
  }

  for (const level of graph.levels) {
    if (level.unchecked === undefined) problems.push(...order(level))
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

function loopMax({ stage }: GraphStage) {
  return stage.kind === 'loop' ? stage.loop?.max : undefined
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
// Why bits: comparing each pair of stages, for each pair of starts, grows
// with the fourth power of the stages.
function order(level: Level): ReadonlyArray<Problem> {
  const { stages } = level
  const follows = level.follows ?? []
  const leadsTo = level.leadsTo ?? []
  const size = stages.length
  const top = level.loop === undefined
  // The stages that need nothing, which a task can start at.
  const roots = noBits(size)
  if (top) {
    for (const stage of stages) {
      if (stage.needs?.length === 0) addBit(roots, stage.index)
    }
  }
  // The roots that a stage is or follows from.
  const rootsOf = (stage: GraphStage): Bits => {
    const own = follows[stage.index] ?? noBits(size)
    const found = own.map((word, index) => word & (roots[index] ?? 0))
    if (hasBit(roots, stage.index)) addBit(found, stage.index)
    return found
  }

  // Where roots meet first: a stage that follows from two of them, none of
  // whose needs follows from both. One problem at each such stage, in the
  // order of the file, which names the roots that meet there first.
  // Why one for a stage and not one for each pair of roots: a stage that
  // needs 200 roots would get 19,900 problems at one place.
  const problems: Array<Problem> = []
  for (const stage of top ? stages : []) {
    const needed = (stage.needs ?? []).flatMap(({ stage: need }) =>
      need === undefined ? [] : [rootsOf(need)],
    )
    if (needed.length < 2) continue
    const all = rootsOf(stage)
    if (needed.some((each) => sameBits(each, all))) continue
    // The roots that a root has met before this stage, by the needs that
    // follow from it: every root of those needs. Roots of the same needs
    // share one answer.
    const metBefore = new Map<string, Bits>()
    const meeting: Array<string> = []
    for (const root of eachBit(all)) {
      const from = needed.flatMap((each, index) =>
        hasBit(each, root) ? [index] : [],
      )
      const key = from.join(',')
      let met = metBefore.get(key)
      if (met === undefined) {
        met = noBits(size)
        for (const index of from) addBits(met, needed[index] as Bits)
        metBefore.set(key, met)
      }
      // A root meets another one here when it has not met every root of
      // this stage before.
      if (!sameBits(met, all)) meeting.push(quoted(stages[root]?.name))
    }
    if (meeting.length < 2) continue
    const [one, two] = meeting
    problems.push({
      level: 'error',
      code: 'needs_other_start',
      file,
      path: `${stage.path}/needs`,
      message:
        meeting.length === 2
          ? `${quoted(stage.name)} follows from ${one} and from ${two}, which both need nothing; a task has one start and never runs both`
          : `${quoted(stage.name)} follows from ${listed(meeting, 'and')}, which all need nothing; a task has one start and never runs more than one of them`,
    })
  }

  // One problem at each stage that nothing orders with an earlier one of
  // the file, which it names. The stages are taken in groups: on the top of
  // the process those that are or follow from one root, in the order of
  // the roots, and inside a loop all of them. A stage is told in the first
  // group in which it has such an earlier one, and that is the first one of
  // the file there.
  const apart: Array<readonly [number, GraphStage, GraphStage]> = []
  for (const stage of stages) {
    // The earlier stages of the file that nothing orders with it.
    const unordered = noBits(stage.index)
    const before = follows[stage.index]
    const after = leadsTo[stage.index]
    for (let word = 0; word < unordered.length; word++) {
      const earlier =
        word === unordered.length - 1 && stage.index % 32 !== 0
          ? (1 << (stage.index % 32)) - 1
          : -1
      unordered[word] = earlier & ~(before?.[word] ?? 0) & ~(after?.[word] ?? 0)
    }
    if (!top) {
      const first = firstBit(unordered)
      if (first !== -1) apart.push([0, stage, stages[first] as GraphStage])
      continue
    }
    // A root is no such stage: it is this one or it comes before it.
    for (const root of eachBit(rootsOf(stage))) {
      const first = firstCommonBit(unordered, leadsTo[root] ?? noBits(size))
      if (first === -1) continue
      apart.push([root, stage, stages[first] as GraphStage])
      break
    }
  }
  apart.sort(([a, one], [b, two]) => a - b || one.index - two.index)
  for (const [, stage, earlier] of apart) {
    problems.push({
      level: 'error',
      code: 'parallel_stages',
      file,
      path: stage.path,
      message: `nothing orders ${quoted(stage.name)} and ${quoted(earlier.name)}, and 0.1 runs one stage of a task at a time`,
      hint: `Add ${quoted(earlier.name)} to the "needs" of ${quoted(stage.name)}, or ${quoted(stage.name)} to the "needs" of ${quoted(earlier.name)}.`,
    })
  }
  return problems
}

// An approval without `subject` or `files` asks about the result of the one stage that
// it needs, and a loop has no result of its own.
function approvalNeeds(
  read: ReadDefinition,
  // The last action stage inside each loop.
  lastInside: ReadonlyMap<GraphStage | undefined, GraphStage | undefined>,
  approval: GraphStage,
): Problem | undefined {
  const { name, stage, path, needs } = approval
  if (stage.kind !== 'approval' || needs === undefined) return undefined
  if (
    writtenSubject(approval) !== undefined ||
    stage.approval?.files !== undefined ||
    read.notRead(file, `${path}/approval/files`) ||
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
  // The example names the last action stage inside the loop.
  const last = lastInside.get(loop)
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
