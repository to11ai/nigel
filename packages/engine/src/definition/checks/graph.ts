import { JsonPointer } from 'effect'
import type { Partly, ReadDefinition } from '../parse.ts'
import type { Stage } from '../stage.ts'
import { addBit, addBits, type Bits, hasBit, noBits } from './bits.ts'
import { oncePerDefinition } from './check.ts'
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
  // What each of its stages follows from, by the index of the stage: the
  // indexes of the stages that it needs, directly or through other stages.
  // Nothing when its order is not known.
  readonly follows: ReadonlyArray<Bits> | undefined
  // What follows from each of its stages, by the index of the stage: the
  // indexes of the stages that need it, directly or through other stages.
  // Nothing when its order is not known.
  readonly leadsTo: ReadonlyArray<Bits> | undefined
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
  // Its place in the stages of its level, counted from 0.
  readonly index: number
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
  // Whether a stage of this name may stand in a part that the parser did not
  // read: the file holds its key in a map of stages, or inside a stage that
  // may be a loop, and its stage was not read.
  readonly mayStandUnread: (name: string) => boolean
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

// Whether a task can start at the stage: it stands at the top of the
// process and needs nothing. The check of the shape and the engine both ask
// this.
export function isStart(stage: GraphStage): boolean {
  return stage.loops.length === 0 && stage.needs?.length === 0
}

// The graph of the process that the parser read, built once for each read
// definition.
export const processGraph: (read: ReadDefinition) => ProcessGraph =
  oncePerDefinition((read) => build(read))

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
      follows: ReadonlyArray<Bits> | undefined
      leadsTo: ReadonlyArray<Bits> | undefined
    }
  >()
  if (isMap(process?.stages)) {
    levels.set(top, {
      path: top,
      loop: undefined,
      stages: [],
      unchecked: undefined,
      cycles: [],
      follows: undefined,
      leadsTo: undefined,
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
      index: level.stages.length,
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
        follows: undefined,
        leadsTo: undefined,
      })
    }
  }

  const first = new Map<string, GraphStage>()
  // The first stage of each name in each level, by the path of the level.
  const firstIn = new Map<string, Map<string, GraphStage>>()
  for (const stage of stages) {
    if (!first.has(stage.name)) first.set(stage.name, stage)
    const own = firstIn.get(stage.level.path) ?? new Map()
    if (!own.has(stage.name)) own.set(stage.name, stage)
    firstIn.set(stage.level.path, own)
  }
  // The names of the stages that the parser did not read, by the place
  // where they stand: the maps of stages, and the inside of each stage that
  // may be a loop. A name counts as a stage that was not read only where
  // the file holds its key. Why: `notRead` is true below every place that
  // was not read, so a loop that was not read would otherwise hold every
  // name. Why made once: a name is looked up for each need and each read,
  // and asking every place for each of them is a step for each pair of a
  // name and a place. Why only when a name is looked up: a file that was
  // not read at all, such as one that passes a limit, is then not read for
  // them.
  let unread:
    | {
        readonly at: ReadonlyMap<string, ReadonlySet<string>>
        readonly anywhere: ReadonlySet<string>
      }
    | undefined
  const unreadNames = () => {
    if (unread !== undefined) return unread
    const at = new Map<string, Set<string>>()
    const anywhere = new Set<string>()
    const places = [top, ...stages.map(({ path }) => `${path}/loop/stages`)]
    for (const place of places) {
      for (const name of read.keysAt(file, place)) {
        if (!read.notRead(file, `${place}/${JsonPointer.escapeToken(name)}`)) {
          continue
        }
        at.set(place, (at.get(place) ?? new Set()).add(name))
        anywhere.add(name)
      }
    }
    unread = { at, anywhere }
    return unread
  }
  const unreadAt = (place: string, name: string) =>
    unreadNames().at.get(place)?.has(name) === true
  const mayStandUnread = (name: string) => unreadNames().anywhere.has(name)
  // A stage of the own level comes first, also one that was not read, so a
  // name does not bind to a stage of the same name in another level.
  const named = (name: string, level: string | undefined) => {
    const own = level === undefined ? undefined : firstIn.get(level)?.get(name)
    if (own !== undefined) return { stage: own, notRead: false }
    if (level !== undefined && unreadAt(level, name)) {
      return { stage: undefined, notRead: true }
    }
    const stage = first.get(name)
    const notRead = stage === undefined && mayStandUnread(name)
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

  for (const level of levels.values()) {
    level.cycles = cyclesOf(level.stages)
    level.unchecked = uncheckedOf(level.stages, level.cycles)
    if (level.unchecked === undefined) {
      const { follows, leadsTo } = orderIn(level.stages)
      level.follows = follows
      level.leadsTo = leadsTo
    }
  }

  const followsFrom = (later: GraphStage, earlier: GraphStage) => {
    const follows = later.level.follows?.[later.index]
    if (later.level !== earlier.level || follows === undefined) return undefined
    return hasBit(follows, earlier.index)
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
    mayStandUnread,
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

// The stages of one level that it needs, in the order that it names them.
function neededIn(stage: GraphStage): ReadonlyArray<GraphStage> {
  return (stage.needs ?? []).flatMap(({ stage: needed }) =>
    needed !== undefined && needed.level === stage.level ? [needed] : [],
  )
}

// What each stage of a level without a cycle follows from, and what
// follows from it, by its index. The walk takes each stage after every
// stage that it needs, so it adds what each of those follows from once, and
// then goes back the same way for what follows. Why no recursion: it
// would go as deep as the longest chain of stages, which is as long as the
// limit on the stages of a process.
function orderIn(stages: ReadonlyArray<GraphStage>): {
  readonly follows: ReadonlyArray<Bits>
  readonly leadsTo: ReadonlyArray<Bits>
} {
  const follows = stages.map(() => noBits(stages.length))
  const leadsTo = stages.map(() => noBits(stages.length))
  const waiting = stages.map((stage) => neededIn(stage).length)
  const dependents = stages.map((): Array<GraphStage> => [])
  for (const stage of stages) {
    for (const needed of neededIn(stage)) dependents[needed.index]?.push(stage)
  }
  const ready = stages.filter(({ index }) => waiting[index] === 0)
  for (let next = 0; next < ready.length; next++) {
    const stage = ready[next] as GraphStage
    const all = follows[stage.index] as Bits
    for (const needed of neededIn(stage)) {
      addBit(all, needed.index)
      addBits(all, follows[needed.index] as Bits)
    }
    for (const later of dependents[stage.index] ?? []) {
      const left = (waiting[later.index] ?? 0) - 1
      waiting[later.index] = left
      if (left === 0) ready.push(later)
    }
  }
  for (let next = ready.length - 1; next >= 0; next--) {
    const stage = ready[next] as GraphStage
    const all = leadsTo[stage.index] as Bits
    for (const later of dependents[stage.index] ?? []) {
      addBit(all, later.index)
      addBits(all, leadsTo[later.index] as Bits)
    }
  }
  return { follows, leadsTo }
}

// The groups of stages of one level whose `needs` form a cycle, a stage
// that needs itself included, each in the order of the file. Tarjan's
// algorithm for the strongly connected parts of a graph, with its own stack
// of the stages that it walks down: the stack of calls would go as deep as
// the longest chain of stages.
function cyclesOf(
  stages: ReadonlyArray<GraphStage>,
): Array<ReadonlyArray<GraphStage>> {
  const index = new Map<GraphStage, number>()
  const low = new Map<GraphStage, number>()
  const stack: Array<GraphStage> = []
  const onStack = new Set<GraphStage>()
  const cycles: Array<ReadonlyArray<GraphStage>> = []
  // The stages that the walk is inside, each with what it needs and how
  // many of those it has walked.
  const path: Array<{
    readonly stage: GraphStage
    readonly needed: ReadonlyArray<GraphStage>
    next: number
  }> = []
  const enter = (stage: GraphStage) => {
    index.set(stage, index.size)
    low.set(stage, index.size - 1)
    stack.push(stage)
    onStack.add(stage)
    path.push({ stage, needed: neededIn(stage), next: 0 })
  }
  const lower = (stage: GraphStage, to: number) =>
    low.set(stage, Math.min(low.get(stage) ?? 0, to))
  for (const start of stages) {
    if (index.has(start)) continue
    enter(start)
    while (path.length > 0) {
      const at = path[path.length - 1] as (typeof path)[number]
      const needed = at.needed[at.next]
      if (needed !== undefined) {
        at.next++
        if (!index.has(needed)) enter(needed)
        else if (onStack.has(needed)) lower(at.stage, index.get(needed) ?? 0)
        continue
      }
      path.pop()
      const { stage } = at
      const parent = path[path.length - 1]
      if (parent !== undefined) lower(parent.stage, low.get(stage) ?? 0)
      if (low.get(stage) !== index.get(stage)) continue
      const part: Array<GraphStage> = []
      for (;;) {
        const member = stack.pop()
        if (member === undefined) break
        onStack.delete(member)
        part.push(member)
        if (member === stage) break
      }
      if (part.length > 1 || at.needed.includes(stage)) {
        cycles.push(part.sort((a, b) => a.index - b.index))
      }
    }
  }
  return cycles.sort((a, b) => (a[0]?.index ?? 0) - (b[0]?.index ?? 0))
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
