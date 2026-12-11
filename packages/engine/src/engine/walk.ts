// The walk: the one function that takes a task on along the graph of its
// process (see The process in docs/design/tasks-and-process.md). Every
// change of the engine ends with it. It runs under the lock of the task,
// reads only the database, and a second call appends nothing.

import { Effect, Schema } from 'effect'
import type {
  GraphStage,
  Level,
  ProcessGraph,
} from '../definition/checks/graph.ts'
import type { TimeLimit } from '../definition/run-spec.ts'
import type { ReportedFiles } from '../runs/end.ts'
import type { Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { Name } from '../store/input.ts'
import { loadDefinition, type Snapshot } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { attachArtifacts } from './artifacts.ts'
import { judge, variablesOf } from './conditions.ts'
import { needDecision } from './decision.ts'
import {
  earlierRunOpen,
  engine,
  enterStage,
  providerOf,
  queueRun,
  runKindOf,
} from './enter.ts'
import { gateAnswer, openGate } from './gates.ts'
import { graphOf } from './graph.ts'
import { ownerInput } from './input.ts'
import { wakeNeeding } from './needs.ts'
import {
  byStage,
  type ProcessState,
  readState,
  timeLeft,
  undecidedResults,
  type Verdict,
} from './state.ts'

// The states of a run that has not ended.
const live = new Set(['queued', 'running', 'waiting', 'paused'])

/** Takes a task on, in a change of its own. */
export const walkTask = ownerInput(
  Schema.Struct({ task: Name.task }),
  (task: string) => ({ task }),
  ({ task }) => withTask(task, walk),
)

/**
 * Takes the task of the change on, as far as it can go by itself. After a
 * move, `moved` is the stage that the move put the task at: its entry and
 * the entries of the loops around it are the decision of a person, and the
 * limit of entries does not refuse them.
 */
export const walk = Effect.fnUntraced(function* (
  context: TaskContext,
  {
    moved,
    files,
  }: { moved?: GraphStage; files?: ReportedFiles | undefined } = {},
) {
  const { tx, task, append, save } = context
  // A task that is finished, cancelled or needs a decision is left alone,
  // and so is one that is blocked or waits at a gate. Why the
  // state of the row: a move in the same change sets the task open.
  const state: ProcessState = yield* readState(tx, task.id)
  if (state.state !== 'open') return
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  )
  const graph = graphOf(snapshot)
  let course =
    state.course === undefined ? undefined : graph.stage(state.course)
  if (course === undefined) {
    return yield* Effect.die(
      new Error(`the task ${task.id} has no course to walk`),
    )
  }
  const at = state.stage === undefined ? undefined : graph.stage(state.stage)
  // A task that the walk left at a loop before 0010_loops.sql entered it
  // without a round: its first round starts now.
  if (
    at !== undefined &&
    isLoop(at) &&
    byStage(state.verdicts, at.name) === undefined &&
    byStage(state.rounds, at.name) === undefined
  ) {
    yield* startRound(context, state, at, 1)
  }
  // The level in which the walk takes the next stage.
  let level =
    at === undefined ? (graph.top ?? course.level) : levelAt(graph, at, state)
  if (
    at !== undefined &&
    byStage(state.verdicts, at.name) === undefined &&
    !isLoop(at)
  ) {
    const kind = runKindOf(at)
    const entered = byStage(state.visits, at.name) ?? 0
    // What the entry handed in: the result of its run, or the answer of a
    // gate, which holds `approved` and `rejected` or `payload`.
    let result: unknown
    // By its kind an agent stage passes, an action stage when its command
    // succeeded, an approval when it was approved, and a signal gate when
    // its payload came.
    let passed: boolean
    // Why the run ended, or nothing for a gate.
    let reason: string | undefined
    if (kind === undefined) {
      // A gate starts no run. A task that the walk left at a gate before
      // 0015_gates.sql entered it without opening it: it opens now.
      const gate = yield* gateAnswer(tx, task.id, at.name, entered)
      if (gate === undefined) {
        yield* openGate(context, state, at, entered)
        return
      }
      // An expired gate gets no verdict, also inside a loop. Why: nobody
      // judged the work, and another round would ask the same person.
      if (gate.state === 'expired') {
        return yield* needDecision(context, 'gate_expired', at.name)
      }
      if (gate.result === undefined) return
      result = gate.result
      passed = gate.state !== 'rejected'
    } else {
      const run = yield* latestRun(tx, task.id, at.name, entered)
      // An entry whose run waited for an earlier one is queued now, when
      // that one is known to be over.
      if (run === undefined) {
        yield* queue(context, state, snapshot, at, kind, entered)
        return
      }
      if (live.has(run.state)) return
      // A run that stopped at the limit of the task needs a decision with
      // `budget_time`. Once a raise came after its last claim, before or
      // after the stop, a new run of the entry is queued, after the check of
      // the budget. Why not the check alone: a runner can count a little
      // less than the limit at which it stopped the run.
      if (stoppedAtTaskLimit(run)) {
        if (!run.raisedSinceClaim) {
          return yield* needDecision(context, 'budget_time', at.name)
        }
        yield* queue(context, state, snapshot, at, kind, entered)
        return
      }
      // A run that failed is no verdict on the work, also inside a loop.
      // Once an owner retried it, a new run of the entry is queued, after
      // the check of the budget.
      if (run.state === 'failed') {
        if (!run.retried) {
          return yield* needDecision(
            context,
            `run_failed:${run.reason}`,
            at.name,
          )
        }
        yield* queue(context, state, snapshot, at, kind, entered)
        return
      }
      // A cancelled run ended with a change that set the task to need a
      // decision; the move after it makes a new entry.
      if (run.state !== 'succeeded') return
      result = run.result
      reason = run.reason
      passed = kind === 'agent' || (isObject(result) && result.ok === true)
    }
    const entry = byStage(state.visits, at.name) ?? 1
    // The result is kept first, so the conditions read it. A new result of
    // the stage ends what a removal of its last one stopped.
    state.results = { ...state.results, [at.name]: result }
    state.emptied = state.emptied.filter(
      (copy) => copy.what !== 'result' || copy.stage !== at.name,
    )
    yield* save({ results: state.results, emptied: state.emptied })
    const variables = variablesOf(graph, task.labels, state, result)
    const removed = undecidedResults(state)
    // The artifacts come from the result before `stops` is read. A model
    // wrote the result of an agent stage, and an owner a result by hand.
    const trust =
      reason === 'by_hand' ? 'person' : kind === 'agent' ? 'agent' : 'external'
    const fault = yield* attachArtifacts(
      context,
      at,
      variables,
      trust,
      removed,
      files,
    )
    if (fault === 'expression_error') {
      return yield* needDecision(context, fault, at.name)
    }
    if (fault !== undefined) {
      return yield* needDecision(context, 'file_fault', at.name, fault)
    }
    // `stops` is read before the verdict, and a true one needs a decision
    // also where the stage would not pass, and inside a loop uses up no
    // round.
    const stops = yield* judge(context, graph, at, 'stops', variables, removed)
    if (stops?.fault !== undefined) {
      return yield* needDecision(context, 'expression_error', at.name)
    }
    if (stops?.value === true) {
      return yield* needDecision(context, 'stopped', at.name)
    }
    // `passes` is read only for a stage that passed by its kind.
    if (passed) {
      const passes = yield* judge(
        context,
        graph,
        at,
        'passes',
        variables,
        removed,
      )
      if (passes?.fault !== undefined) {
        return yield* needDecision(context, 'expression_error', at.name)
      }
      passed = passes?.value !== false
    }
    const verdict: Verdict = passed ? 'passed' : 'not_passed'
    state.verdicts = { ...state.verdicts, [at.name]: verdict }
    yield* save({ verdicts: state.verdicts })
    yield* append({
      type: passed ? 'stage.passed' : 'stage.not_passed',
      payload: { stage: at.name, entry },
      actor: engine,
    })
    if (!passed) {
      // Outside a loop the task needs a decision. Inside one the round of
      // the nearest loop ends.
      const [loop] = at.loops
      if (loop === undefined) {
        return yield* needDecision(context, 'not_passed', at.name)
      }
      if (!(yield* endRound(context, graph, state, loop))) return
      course = graph.stage(state.course ?? course.name) ?? course
      level = innerLevel(graph, loop)
    }
  }
  for (;;) {
    const next = nextStage(graph, course, level, state)
    if (next === undefined) {
      const open = onLevel(graph, course, level).filter(
        ({ name }) => !done(byStage(state.verdicts, name)),
      )
      if (open.length > 0) {
        return yield* Effect.die(
          new Error(
            `the task ${task.id} can enter no stage, and ${open.map(({ name }) => name).join(', ')} of its course have not passed`,
          ),
        )
      }
      const loop = level.loop
      if (loop === undefined) {
        yield* save({ state: 'finished' })
        yield* append({ type: 'task.finished', payload: {}, actor: engine })
        yield* wakeNeeding(context)
        return
      }
      // A round in which every stage passed or was skipped: the loop has
      // passed, and the walk goes on in the level around it.
      state.verdicts = { ...state.verdicts, [loop.name]: 'passed' }
      yield* save({ verdicts: state.verdicts })
      yield* append({
        type: 'stage.passed',
        payload: {
          stage: loop.name,
          entry: byStage(state.visits, loop.name) ?? 1,
        },
        actor: engine,
      })
      level = loop.level
      continue
    }
    // An entry that a person decided with a move: the target of the move
    // and each loop around it. Neither its `when` nor the limit of entries
    // refuses it. By the place in the file: the graph of the walk can be
    // another object than the one that the move read.
    const decided =
      moved !== undefined &&
      [moved, ...moved.loops].some(({ path }) => path === next.path)
    // A stage whose `when` is false is skipped: it is not entered and has
    // no run, and it counts as passed for the stages that need it. It is
    // read again in every round.
    const when = decided
      ? undefined
      : yield* judge(
          context,
          graph,
          next,
          'when',
          variablesOf(graph, task.labels, state),
          undecidedResults(state),
        )
    if (when?.fault !== undefined) {
      return yield* needDecision(context, 'expression_error', next.name)
    }
    if (when?.value === false) {
      state.verdicts = { ...state.verdicts, [next.name]: 'skipped' }
      yield* save({ verdicts: state.verdicts })
      yield* append({
        type: 'stage.skipped',
        payload: { stage: next.name },
        actor: engine,
      })
      continue
    }
    // The limit of the entries of a stage holds across rounds and loops.
    if (
      !decided &&
      (byStage(state.visits, next.name) ?? 0) >= defaults.engine.stageEntries
    ) {
      return yield* needDecision(context, 'max_visits', next.name)
    }
    state.visits = yield* enterStage(context, state.visits, next)
    state.stage = next.name
    if (!isLoop(next)) {
      const kind = runKindOf(next)
      const entry = byStage(state.visits, next.name) ?? 1
      // A gate starts no run: it opens in the same change.
      if (kind === undefined) {
        yield* openGate(context, state, next, entry)
      } else {
        yield* queue(context, state, snapshot, next, kind, entry)
      }
      return
    }
    // A loop starts its first round, and the task stands at the stage
    // inside it that it enters next.
    yield* startRound(context, state, next, 1)
    level = innerLevel(graph, next)
  }
})

// Queues the run of an entry, after the checks that come before a run (see
// The process in docs/design/tasks-and-process.md): while an earlier run of
// the task is not yet known to be over, nothing happens, and a later walk
// queues it. A task whose active time has reached its limit needs a
// decision instead. The limit is what a raise set, or else the budget of the
// project in the snapshot of the task; a project without `budget.duration`
// sets none.
const queue = Effect.fnUntraced(function* (
  context: TaskContext,
  state: ProcessState,
  snapshot: Snapshot,
  stage: GraphStage,
  kind: 'agent' | 'action',
  entry: number,
) {
  if (yield* earlierRunOpen(context)) return
  const left = timeLeft(state, snapshot.definition.project)
  if (left !== undefined && left <= 0) {
    return yield* needDecision(context, 'budget_time', stage.name)
  }
  yield* queueRun(
    context,
    stage,
    kind,
    entry,
    providerOf(snapshot.definition, stage),
  )
})

// Ends the round of a loop. After its last round the loop has not passed,
// and the task needs a decision with its rounds: a loop around it starts no
// new round. Otherwise every stage inside it is open again, those of a loop
// inside it as well, and the next round starts. True when it started one.
const endRound = Effect.fnUntraced(function* (
  context: TaskContext,
  graph: ProcessGraph,
  state: ProcessState,
  loop: GraphStage,
) {
  const round = byStage(state.rounds, loop.name) ?? 1
  const entry = byStage(state.visits, loop.name) ?? 1
  const declared: Readonly<Record<string, unknown>> = loop.stage
  const written = isObject(declared.loop) ? declared.loop.max : undefined
  const max =
    typeof written === 'number' ? written : defaults.definition.loopRounds
  if (round >= max) {
    state.verdicts = { ...state.verdicts, [loop.name]: 'not_passed' }
    yield* context.save({ verdicts: state.verdicts })
    yield* context.append({
      type: 'stage.not_passed',
      payload: { stage: loop.name, entry, rounds: round },
      actor: engine,
    })
    yield* needDecision(context, 'not_passed', loop.name, { rounds: round })
    return false
  }
  const inside = new Set(
    graph.stages
      .filter((stage) => stage.loops.includes(loop))
      .map(({ name }) => name),
  )
  state.verdicts = Object.fromEntries(
    Object.entries(state.verdicts).filter(([name]) => !inside.has(name)),
  )
  // A move into the loop passed the stages before its target for one
  // round only: from the next round on, the whole loop is on the course.
  const course =
    state.course === undefined ? undefined : graph.stage(state.course)
  if (course?.loops.includes(loop) === true) state.course = loop.name
  yield* context.save({
    verdicts: state.verdicts,
    ...(state.course === undefined ? {} : { course: state.course }),
  })
  yield* startRound(context, state, loop, round + 1)
  return true
})

// Starts a round of a loop: the round is kept with the task, and
// `loop.round_started` names the loop, its entry and the round.
const startRound = Effect.fnUntraced(function* (
  context: TaskContext,
  state: ProcessState,
  loop: GraphStage,
  round: number,
) {
  state.rounds = { ...state.rounds, [loop.name]: round }
  yield* context.save({ rounds: state.rounds })
  yield* context.append({
    type: 'loop.round_started',
    payload: {
      loop: loop.name,
      entry: byStage(state.visits, loop.name) ?? 1,
      round,
    },
    actor: engine,
  })
})

// Whether a stage is a loop.
const isLoop = (stage: GraphStage) => stage.stage.kind === 'loop'

// The level inside a loop.
function innerLevel(graph: ProcessGraph, loop: GraphStage): Level {
  const level = graph.levels.find((level) => level.loop === loop)
  if (level === undefined) {
    throw new Error(`the loop ${loop.name} has no stages that were read`)
  }
  return level
}

// The level in which the walk goes on from the stage that the task stands
// at: the level of that stage, or the level around a loop that has its
// verdict already. A loop that the task entered and that has no verdict
// goes on inside.
function levelAt(
  graph: ProcessGraph,
  at: GraphStage,
  state: ProcessState,
): Level {
  let level =
    isLoop(at) && byStage(state.verdicts, at.name) === undefined
      ? innerLevel(graph, at)
      : at.level
  while (
    level.loop !== undefined &&
    byStage(state.verdicts, level.loop.name) !== undefined
  ) {
    level = level.loop.level
  }
  return level
}

// Whether a stage counts as passed for the stages that need it.
const done = (verdict: Verdict | undefined) =>
  verdict === 'passed' || verdict === 'skipped'

// The stages of a level that are on the course of the task, in the order of
// the file. In the level of the stage at which the course begins, or of the
// loop that holds it, they are that stage and every stage that follows from
// it. In every other level they are all its stages.
function onLevel(
  graph: ProcessGraph,
  course: GraphStage,
  level: Level,
): ReadonlyArray<GraphStage> {
  const from = [course, ...course.loops].find((stage) => stage.level === level)
  if (from === undefined) return level.stages
  return level.stages.filter(
    (stage) => stage === from || graph.followsFrom(stage, from) === true,
  )
}

// The next stage to enter in a level: the first one on the course, in the
// order of the file, that has no verdict in this round and whose needs have
// all passed or were skipped. 0.1 refuses a process in which two could be
// ready, so the order only makes the walk the same every time.
function nextStage(
  graph: ProcessGraph,
  course: GraphStage,
  level: Level,
  state: ProcessState,
): GraphStage | undefined {
  return onLevel(graph, course, level).find(
    (stage) =>
      byStage(state.verdicts, stage.name) === undefined &&
      (stage.needs ?? []).every(
        (need) =>
          need.stage !== undefined &&
          done(byStage(state.verdicts, need.stage.name)),
      ),
  )
}

// The newest run of an entry of a stage. Ids sort by the time they were
// made.
const latestRun = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  stage: string,
  entry: number,
) {
  const [row] = yield* tx.query(
    `select r.state, r.reason, r.result, r.time_limit_of, r.retried,
            exists (
              select 1 from events raised
               where raised.task = r.task and raised.type = 'budget.raised'
                 and raised.position > (
                   select max(started.position) from events started
                    where started.task = r.task and started.run = r.id
                      and started.type = 'run.started')
            ) as raised_since_claim
       from runs r
      where r.task = $1 and r.stage = $2 and r.entry = $3
      order by r.id desc limit 1`,
    [task, stage, entry],
  )
  if (row === undefined) return undefined
  return {
    state: String(row.state),
    reason: row.reason === null ? undefined : String(row.reason),
    result: row.result as unknown,
    timeLimitOf: row.time_limit_of as TimeLimit['timeLimitOf'] | null,
    /** Whether a raise came after the last claim of the run. */
    raisedSinceClaim: row.raised_since_claim === true,
    /** An owner retried it: the walk queues a new run of its entry. */
    retried: row.retried === true,
  }
})

// Whether a run failed because it stopped at the time limit of its task: its
// time limit was the one of the task, and it failed with the reason of a
// stop at a time limit, `budget_time` for an agent run and `timeout` for an
// action.
const stoppedAtTaskLimit = (run: {
  readonly state: string
  readonly reason: string | undefined
  readonly timeLimitOf: TimeLimit['timeLimitOf'] | null
}) =>
  run.state === 'failed' &&
  run.timeLimitOf === 'task' &&
  (run.reason === 'budget_time' || run.reason === 'timeout')
