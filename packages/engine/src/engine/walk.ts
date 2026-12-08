// The walk: the one function that takes a task on along the graph of its
// process (see The walk and When a stage passes in the spec of #5). Every
// change of the engine ends with it. It runs under the lock of the task,
// reads only the database, and a second call appends nothing.

import { Effect } from 'effect'
import type { GraphStage, ProcessGraph } from '../definition/checks/graph.ts'
import type { Statements } from '../store/database.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { judge, variablesOf } from './conditions.ts'
import { needDecision } from './decision.ts'
import { engine, enterStage, runKindOf } from './enter.ts'
import { graphOf } from './graph.ts'
import { byStage, type ProcessState, readState, type Verdict } from './state.ts'

// The states of a run that has not ended.
const live = new Set(['queued', 'running', 'waiting', 'paused'])

/** Takes a task on, in a change of its own. */
export const walkTask = (task: string) => withTask(task, walk)

/** Takes the task of the change on, as far as it can go by itself. */
export const walk = Effect.fnUntraced(function* (context: TaskContext) {
  const { tx, task, append, save } = context
  // A task that is finished, cancelled or needs a decision is left alone,
  // and so is one that is blocked (#127) or waits at a gate (#6).
  if (task.state !== 'open') return
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  )
  const graph = graphOf(snapshot)
  const state: ProcessState = yield* readState(tx, task.id)
  for (;;) {
    const at = state.stage === undefined ? undefined : graph.stage(state.stage)
    if (at !== undefined && byStage(state.verdicts, at.name) === undefined) {
      // A gate waits until #6 opens it.
      const kind = runKindOf(at)
      if (kind === undefined) return
      const run = yield* latestRun(
        tx,
        task.id,
        at.name,
        byStage(state.visits, at.name) ?? 0,
      )
      if (run === undefined || live.has(run.state)) return
      // A run that failed is no verdict on the work.
      if (run.state === 'failed') {
        return yield* needDecision(context, `run_failed:${run.reason}`, at.name)
      }
      // #125 queues the next run of a cancelled one.
      if (run.state !== 'succeeded') return
      const entry = byStage(state.visits, at.name) ?? 1
      // The result is kept first, so the conditions read it.
      state.results = { ...state.results, [at.name]: run.result }
      yield* save({ results: state.results })
      const variables = variablesOf(graph, task.labels, state, run.result)
      // `stops` is read before the verdict, and a true one needs a decision
      // also where the stage would not pass.
      const stops = yield* judge(context, graph, at, 'stops', variables)
      if (stops?.fault !== undefined) {
        return yield* needDecision(context, 'expression_error', at.name)
      }
      if (stops?.value === true) {
        return yield* needDecision(context, 'stopped', at.name)
      }
      let passed =
        kind === 'agent' || (isObject(run.result) && run.result.ok === true)
      // `passes` is read only for a stage that passed by its kind.
      if (passed) {
        const passes = yield* judge(context, graph, at, 'passes', variables)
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
      if (!passed) return yield* needDecision(context, 'not_passed', at.name)
    }
    const course =
      state.course === undefined ? undefined : graph.stage(state.course)
    if (course === undefined) {
      return yield* Effect.die(
        new Error(`the task ${task.id} has no course to walk`),
      )
    }
    const next = nextStage(graph, course, state)
    if (next === undefined) {
      const open = onCourse(graph, course).filter(
        ({ name }) => !done(byStage(state.verdicts, name)),
      )
      if (open.length > 0) {
        return yield* Effect.die(
          new Error(
            `the task ${task.id} can enter no stage, and ${open.map(({ name }) => name).join(', ')} of its course have not passed`,
          ),
        )
      }
      yield* save({ state: 'finished' })
      yield* append({ type: 'task.finished', payload: {}, actor: engine })
      return
    }
    // A stage whose `when` is false is skipped: it is not entered and has
    // no run, and it counts as passed for the stages that need it.
    const when = yield* judge(
      context,
      graph,
      next,
      'when',
      variablesOf(graph, task.labels, state),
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
    state.visits = yield* enterStage(context, state.visits, next)
    state.stage = next.name
  }
})

// Whether a stage counts as passed for the stages that need it.
const done = (verdict: Verdict | undefined) =>
  verdict === 'passed' || verdict === 'skipped'

// The stages of the level of the course that are on it: the stage at which
// it begins and every stage that follows from it, in the order of the file.
function onCourse(
  graph: ProcessGraph,
  course: GraphStage,
): ReadonlyArray<GraphStage> {
  return course.level.stages.filter(
    (stage) => stage === course || graph.followsFrom(stage, course) === true,
  )
}

// The next stage to enter: the first one on the course, in the order of the
// file, that has no verdict in this round and whose needs have all passed or
// were skipped. 0.1 refuses a process in which two could be ready, so the
// order only makes the walk the same every time.
function nextStage(
  graph: ProcessGraph,
  course: GraphStage,
  state: ProcessState,
): GraphStage | undefined {
  return onCourse(graph, course).find(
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
    `select state, reason, result from runs
      where task = $1 and stage = $2 and entry = $3
      order by id desc limit 1`,
    [task, stage, entry],
  )
  if (row === undefined) return undefined
  return {
    state: String(row.state),
    reason: row.reason === null ? undefined : String(row.reason),
    result: row.result as unknown,
  }
})
