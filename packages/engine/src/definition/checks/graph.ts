import { JsonPointer } from 'effect'
import type { Partly, ReadDefinition } from '../parse.ts'
import type { Stage } from '../stage.ts'
import { everyStage } from './stages.ts'

// The graph of the process as far as it was read: its levels, what each
// stage needs, and what follows from what. The check of the shape reports
// its faults, and the checks of reads ask it which stage needs which.

// A level is the top of the process or the inside of one loop. A loop
// counts as one stage of its level.
export interface Level {
  // The JSON pointer of its map of stages in project.yaml.
  readonly path: string
  // The loop whose inside it is, or nothing for the top of the process.
  readonly loop: GraphStage | undefined
  // Its stages in the order of the file.
  readonly stages: ReadonlyArray<GraphStage>
  // Why the order of its stages is not known: a `needs` of the level was
  // not read, names no stage or a stage of another level, or forms a
  // cycle. Nothing when it is known.
  readonly unchecked: Unchecked | undefined
  // The groups of its stages whose `needs` form a cycle, each in the order
  // of the file.
  readonly cycles: ReadonlyArray<ReadonlyArray<GraphStage>>
}

// The first fault, in the order of the file, that keeps the order of a
// level from being known.
export interface Unchecked {
  readonly stage: GraphStage
  // The code of the error, or `not_read` when the parser did not read the
  // `needs` of the stage or the stage that it names.
  readonly code:
    | 'not_read'
    | 'unknown_stage'
    | 'need_outside_loop'
    | 'needs_cycle'
  // The need at fault. Nothing when the whole `needs` was not read.
  readonly need: Need | undefined
}

export interface GraphStage {
  readonly name: string
  readonly stage: Partly<Stage>
  // The JSON pointer of the stage in project.yaml.
  readonly path: string
  readonly level: Level
  // The loops that hold it, the nearest first.
  readonly loops: ReadonlyArray<GraphStage>
  // What it needs, in the order that it names them. Nothing when its
  // `needs` was not read.
  readonly needs: ReadonlyArray<Need> | undefined
}

// One name in the `needs` of a stage.
export interface Need {
  readonly name: string
  // The JSON pointer of the name: the key `needs`, or its item when the
  // key holds a list.
  readonly path: string
  // The stage of this name: the one of the same level, or else the first
  // one of the process. Nothing when no stage that was read has the name.
  readonly stage: GraphStage | undefined
  // True when no stage that was read has the name and a stage of the name
  // may stand in a part that was not read.
  readonly notRead: boolean
}

// A stage that a task can start at: `process.start` or the `start` of a
// signal file.
export interface Start {
  readonly file: string
  readonly path: string
  readonly name: string
  // The stage of this name: the one of the top of the process, or else the
  // first one of the process. Nothing when no stage that was read has it.
  readonly stage: GraphStage | undefined
  // As for a need.
  readonly notRead: boolean
}

export interface ProcessGraph {
  // Every stage that was read, at every depth and in the order of the file,
  // a loop before the stages inside it. A name that comes twice is here
  // twice.
  readonly stages: ReadonlyArray<GraphStage>
  // Every level whose map of stages was read, the top of the process first.
  readonly levels: ReadonlyArray<Level>
  // The top of the process. Nothing when its map of stages was not read.
  readonly top: Level | undefined
  // Each start whose name was read.
  readonly starts: ReadonlyArray<Start>
  // True when the name of every start was read, so `starts` holds them all.
  readonly startsKnown: boolean
  // The first stage of the process with this name.
  readonly stage: (name: string) => GraphStage | undefined
  // Whether `later` follows from `earlier`: both stand in one level, and
  // `later` needs `earlier`, directly or through other stages. Nothing when
  // the order of their level is not known or they stand in two levels.
  readonly followsFrom: (
    later: GraphStage,
    earlier: GraphStage,
  ) => boolean | undefined
  // Whether `reader` needs `stage` for a read: it follows from that stage,
  // it stands inside a loop that follows from that stage, or it follows
  // from a loop that holds that stage, at any depth. Nothing when the order
  // of a level that decides it is not known.
  readonly needsForRead: (
    reader: GraphStage,
    stage: GraphStage,
  ) => boolean | undefined
}

const graphs = new WeakMap<ReadDefinition, ProcessGraph>()

// The graph of the process that the parser read, built once for each read
// definition.
export function processGraph(read: ReadDefinition): ProcessGraph {
  const known = graphs.get(read)
  if (known !== undefined) return known
  const graph = build(read)
  graphs.set(read, graph)
  return graph
}

const file = 'project.yaml'
const top = '/process/stages'

function build(read: ReadDefinition): ProcessGraph {
  const process = read.project?.process
  // The levels by the pointer of their map of stages.
  const levels = new Map<
    string,
    {
      path: string
      loop: GraphStage | undefined
      stages: Array<GraphStage>
      unchecked: Unchecked | undefined
      cycles: Array<ReadonlyArray<GraphStage>>
    }
  >()
  if (isMap(process?.stages)) {
    levels.set(top, {
      path: top,
      loop: undefined,
      stages: [],
      unchecked: undefined,
      cycles: [],
    })
  }
  const byPath = new Map<string, GraphStage>()
  const stages: Array<GraphStage> = []
  const needsOf = new Map<GraphStage, ReadonlyArray<string> | undefined>()
  for (const { name, stage, path, level: at } of everyStage(read.project)) {
    const level = levels.get(at)
    if (level === undefined) continue
    const loops =
      level.loop === undefined ? [] : [level.loop, ...level.loop.loops]
    const node: GraphStage & { needs: ReadonlyArray<Need> | undefined } = {
      name,
      stage,
      path,
      level,
      loops,
      needs: undefined,
    }
    level.stages.push(node)
    stages.push(node)
    byPath.set(path, node)
    needsOf.set(node, namesOf(stage.needs))
    if (stage.kind === 'loop' && isMap(stage.loop?.stages)) {
      const inside = `${path}/loop/stages`
      levels.set(inside, {
        path: inside,
        loop: node,
        stages: [],
        unchecked: undefined,
        cycles: [],
      })
    }
  }

  const first = new Map<string, GraphStage>()
  for (const stage of stages) {
    if (!first.has(stage.name)) first.set(stage.name, stage)
  }
  // The places where a stage may stand that the parser did not read: the
  // maps of stages, and the inside of each stage that may be a loop. A name
  // counts as a stage that was not read only where the file holds its key.
  // Why: `notRead` is true below every place that was not read, so a loop
  // that was not read would otherwise hold every name.
  const places = [top, ...stages.map(({ path }) => `${path}/loop/stages`)]
  const unreadAt = (place: string, name: string) => {
    const at = `${place}/${JsonPointer.escapeToken(name)}`
    return (
      read.notRead(file, at) &&
      !samePlace(read.positionOf(file, at), read.positionOf(file, place))
    )
  }
  // A stage of the own level comes first, also one that was not read, so a
  // name does not bind to a stage of the same name in another level.
  const named = (name: string, level: string | undefined) => {
    const own =
      level === undefined
        ? undefined
        : levels.get(level)?.stages.find((stage) => stage.name === name)
    if (own !== undefined) return { stage: own, notRead: false }
    if (level !== undefined && unreadAt(level, name)) {
      return { stage: undefined, notRead: true }
    }
    const stage = first.get(name)
    const notRead =
      stage === undefined && places.some((place) => unreadAt(place, name))
    return { stage, notRead }
  }

  for (const stage of stages) {
    const names = needsOf.get(stage)
    if (names === undefined) continue
    // A list is written as a list when its first item stands apart from
    // the key; a single name is written as text.
    const key = `${stage.path}/needs`
    const listed =
      names.length > 0 &&
      !samePlace(read.positionOf(file, key), read.positionOf(file, `${key}/0`))
    ;(stage as { needs: ReadonlyArray<Need> | undefined }).needs = names.map(
      (name, index) => ({
        name,
        path: listed ? `${key}/${index}` : key,
        ...named(name, stage.level.path),
      }),
    )
  }

  // What each stage follows from, in a level whose order is known.
  const follows = new Map<GraphStage, ReadonlySet<GraphStage>>()
  for (const level of levels.values()) {
    level.cycles = cyclesOf(level.stages)
    level.unchecked = uncheckedOf(level.stages, level.cycles)
    if (level.unchecked !== undefined) continue
    const visit = (stage: GraphStage): ReadonlySet<GraphStage> => {
      const known = follows.get(stage)
      if (known !== undefined) return known
      const all = new Set<GraphStage>()
      for (const { stage: earlier } of stage.needs ?? []) {
        if (earlier === undefined) continue
        all.add(earlier)
        for (const before of visit(earlier)) all.add(before)
      }
      follows.set(stage, all)
      return all
    }
    for (const stage of level.stages) visit(stage)
  }

  const followsFrom = (later: GraphStage, earlier: GraphStage) => {
    if (later.level !== earlier.level) return undefined
    return follows.get(later)?.has(earlier)
  }

  const starts: Array<Start> = []
  let startsKnown = true
  const start = (at: string, path: string, name: unknown) => {
    if (typeof name === 'string') {
      starts.push({ file: at, path, name, ...named(name, top) })
    } else if (read.notRead(at, path)) startsKnown = false
  }
  if (read.project !== undefined) {
    start(file, '/process/start', process?.start)
  }
  for (const [name, signal] of Object.entries(read.signals)) {
    start(`signals/${name}.yaml`, '/start', signal.start)
  }

  return {
    stages,
    levels: [...levels.values()],
    top: levels.get(top),
    starts,
    startsKnown,
    stage: (name) => first.get(name),
    followsFrom,
    needsForRead: (reader, stage) => {
      let unknown = false
      for (const later of [reader, ...reader.loops]) {
        for (const earlier of [stage, ...stage.loops]) {
          // A loop that holds both says nothing: it does not follow from
          // itself, and its own level need not be known.
          if (later === earlier || later.level !== earlier.level) continue
          const answer = followsFrom(later, earlier)
          if (answer === true) return true
          if (answer === undefined) unknown = true
        }
      }
      return unknown ? undefined : false
    },
  }
}

// The names of a `needs` that was read, or nothing.
function namesOf(
  needs: ReadonlyArray<string | undefined> | undefined,
): ReadonlyArray<string> | undefined {
  if (needs === undefined) return undefined
  const names = needs.filter((name) => typeof name === 'string')
  return names.length === needs.length ? names : undefined
}

// The first fault of a level, in the order of the file, that keeps its
// order from being known.
function uncheckedOf(
  stages: ReadonlyArray<GraphStage>,
  cycles: ReadonlyArray<ReadonlyArray<GraphStage>>,
): Unchecked | undefined {
  const inCycle = new Set(cycles.flat())
  for (const stage of stages) {
    if (stage.needs === undefined) {
      return { stage, code: 'not_read', need: undefined }
    }
    for (const need of stage.needs) {
      if (need.notRead) return { stage, code: 'not_read', need }
      if (need.stage === undefined)
        return { stage, code: 'unknown_stage', need }
      if (need.stage.level !== stage.level) {
        return { stage, code: 'need_outside_loop', need }
      }
    }
    if (inCycle.has(stage)) {
      return { stage, code: 'needs_cycle', need: undefined }
    }
  }
  return undefined
}

// The groups of stages of one level whose `needs` form a cycle, a stage
// that needs itself included, each in the order of the file. Tarjan's
// algorithm for the strongly connected parts of a graph.
function cyclesOf(
  stages: ReadonlyArray<GraphStage>,
): Array<ReadonlyArray<GraphStage>> {
  const order = new Map(stages.map((stage, index) => [stage, index]))
  const edges = (stage: GraphStage) =>
    (stage.needs ?? []).flatMap(({ stage: needed }) =>
      needed !== undefined && needed.level === stage.level ? [needed] : [],
    )
  const index = new Map<GraphStage, number>()
  const low = new Map<GraphStage, number>()
  const stack: Array<GraphStage> = []
  const onStack = new Set<GraphStage>()
  const cycles: Array<ReadonlyArray<GraphStage>> = []
  const connect = (stage: GraphStage) => {
    index.set(stage, index.size)
    low.set(stage, index.get(stage) ?? 0)
    stack.push(stage)
    onStack.add(stage)
    for (const needed of edges(stage)) {
      if (!index.has(needed)) {
        connect(needed)
        low.set(stage, Math.min(low.get(stage) ?? 0, low.get(needed) ?? 0))
      } else if (onStack.has(needed)) {
        low.set(stage, Math.min(low.get(stage) ?? 0, index.get(needed) ?? 0))
      }
    }
    if (low.get(stage) !== index.get(stage)) return
    const part: Array<GraphStage> = []
    for (;;) {
      const member = stack.pop()
      if (member === undefined) break
      onStack.delete(member)
      part.push(member)
      if (member === stage) break
    }
    if (part.length > 1 || edges(stage).includes(stage)) {
      cycles.push(
        part.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
      )
    }
  }
  for (const stage of stages) if (!index.has(stage)) connect(stage)
  return cycles.sort(
    (a, b) =>
      (order.get(a[0] as GraphStage) ?? 0) -
      (order.get(b[0] as GraphStage) ?? 0),
  )
}

function isMap(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function samePlace(
  a: { readonly line: number; readonly column: number } | undefined,
  b: { readonly line: number; readonly column: number } | undefined,
): boolean {
  return a?.line === b?.line && a?.column === b?.column
}
