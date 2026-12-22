// The fold: the process events of a task, in their order, give the state
// that the tables hold for it (see The thread gives the state again in
// docs/design/tasks-and-process.md#the-event-contract). It reads no stream
// event, and it reads a removed event by its structure.

import { Effect, Schema } from 'effect'
import type { ProcessGraph } from '../definition/checks/graph.ts'
import type { TimeLimit } from '../definition/run-spec.ts'
import { Database, type Statements } from '../store/database.ts'
import type { Actor, Event } from '../store/event.ts'
import { noUsage, type PayloadOf, type Usage } from '../store/event-types.ts'
import { Name, storeInput } from '../store/input.ts'
import { NotFoundError } from '../store/not-found.ts'
import { newest } from '../store/readers.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject, withStructure } from '../store/structure.ts'
import type { TaskState } from '../store/task.ts'
import { eventColumns, eventOf } from '../store/thread.ts'
import type { KeptCopy } from '../store/with-task.ts'
import { graphOf, movedVerdicts } from './graph.ts'
import { ownerInput } from './input.ts'
import { decideAll, gateKey, gateResult, type Verdict } from './state.ts'
import { type AttemptUsage, taskUsage } from './usage.ts'

/** A run of a task, as the fold gives it. */
export interface FoldedRun {
  readonly stage: string
  readonly entry: number
  readonly kind: 'agent' | 'action'
  readonly state: string
  readonly reason: string | null
  readonly activeMs: number
  /** Its result, or null when it has none or the result was removed. */
  readonly result: unknown
  readonly over: boolean
  /** Its newest attempt, or null before the first one started. */
  readonly attempt: number | null
  /** The runner that holds its newest attempt, or null. */
  readonly holder: string | null
  /** What its newest attempt used, or null before the first one started. */
  readonly usage: unknown
  /** The attempts whose lease ran out. */
  readonly lostAttempts: number
  /** The attempts that its runner gave back. */
  readonly giveBacks: number
  /**
   * The time before which no claim takes it after an attempt that could not
   * run, or null.
   */
  readonly nextTry: string | null
  /**
   * Which limit the time limit of its newest attempt was, `run` or `task`, or
   * null before the first one started.
   */
  readonly timeLimitOf: TimeLimit['timeLimitOf'] | null
  /**
   * Whether an owner retried it after it failed: while it is the newest run
   * of its entry, the walk queues a new run of the entry.
   */
  readonly retried: boolean
}

/**
 * A gate of a task, as the fold gives it. Neither the subject nor the salt
 * of the digest is in the thread, so the fold gives neither stored copy.
 */
export interface FoldedGate {
  readonly state: string
  readonly digest: string
  readonly role: string
  /** The deadline, as `gate.opened` writes it. */
  readonly deadline: string
  /** The person who answered, the board, and how the subject was shown. */
  readonly by?: Actor
  readonly board?: PayloadOf<'gate.answered'>['board']
  readonly shown?: PayloadOf<'gate.answered'>['shown']
  /** The note of a decision, unless it was removed. */
  readonly note?: string
  /** The payload of a signal gate, a JSON value, unless it was removed. */
  readonly payload?: unknown
}

/**
 * A question of a task, as the fold gives it. A removal empties its text,
 * so the fold gives no text.
 */
export interface FoldedQuestion {
  /** The run that asked it. */
  readonly run: string
  readonly to?: ReadonlyArray<string>
  readonly state: string
  /** The person or the engine that closed it. */
  readonly by?: Actor
}

interface FoldedSubAgent {
  readonly run: string
  readonly attempt: number
  readonly execution: number
  readonly parent: number | null
  readonly name?: string
  readonly model?: string
  readonly startedAt: string
  readonly status:
    | 'running'
    | 'finished'
    | 'failed'
    | 'cancelled'
    | 'unconfirmed'
  readonly durationMs?: number
}

interface AttemptHistory {
  readonly outcome:
    | PayloadOf<'run.ended'>['state']
    | 'lost'
    | 'paused'
    | 'released'
    | 'retried'
  readonly activeMs: number
  readonly source: AttemptUsage['source']
  readonly coverage: AttemptUsage['coverage'] | null
}

/** A task, as the fold gives it. */
export interface FoldedTask {
  readonly state: TaskState
  readonly reason: string | null
  /** The ids of the tasks that it needs. */
  readonly needs: ReadonlyArray<string>
  readonly stage: string | null
  readonly course: string | null
  readonly visits: Readonly<Record<string, number>>
  readonly verdicts: Readonly<Record<string, Verdict>>
  /** The round of each loop that the task entered. */
  readonly rounds: Readonly<Record<string, number>>
  readonly results: Readonly<Record<string, unknown>>
  /** The copies that removals emptied, in their order. */
  readonly emptied: ReadonlyArray<KeptCopy>
  readonly activeMs: number
  /** Known amounts and gaps of the agent attempts that ended. */
  readonly usage: ReturnType<typeof taskUsage>
  /** Task inspection leaves out the identities in the diagnostic fold. */
  readonly history: Pick<FoldedTask['usage'], 'tokens' | 'usd'> & {
    readonly activeMs: number
    readonly attempts: ReadonlyArray<AttemptHistory>
  }
  /** The limit of the active time that a raise set, or null. */
  readonly timeLimitMs: number | null
  /** The runs by their id. */
  readonly runs: Readonly<Record<string, FoldedRun>>
  /** Executions in launch order, including those of earlier attempts. */
  readonly subAgents: ReadonlyArray<FoldedSubAgent>
  /** The gates by their name and their entry, as `<gate>:<entry>`. */
  readonly gates: Readonly<Record<string, FoldedGate>>
  /** The questions by their number. */
  readonly questions: Readonly<Record<string, FoldedQuestion>>
}

type Members = Readonly<Record<string, unknown>>

/**
 * Folds the process events of a whole thread, oldest first. `graph` is the
 * graph of the definition of the task: a move passes stages without an
 * event, and a round of a loop opens stages that the thread may never have
 * named, so only the graph tells which. Without it, a move opens every
 * stage, and a round opens the stages that the thread names inside it.
 */
export function foldEvents(
  events: ReadonlyArray<Event>,
  graph?: ProcessGraph,
): FoldedTask {
  let state: TaskState = 'open'
  let reason: string | null = null
  let needs: ReadonlyArray<string> = []
  let stage: string | null = null
  let course: string | null = null
  const visits: Record<string, number> = {}
  const verdicts: Record<string, Verdict> = {}
  const rounds: Record<string, number> = {}
  // The loops that the task is inside, the outermost first, each with the
  // stages that it entered or judged since it was entered. The thread
  // names no level, so a new round opens what happened inside the loop.
  const loops: Array<{ name: string; inside: Set<string> }> = []
  const inside = new Map<string, Set<string>>()
  const happened = (name: string) => {
    for (const loop of loops) if (loop.name !== name) loop.inside.add(name)
  }
  const leave = (name: string) => {
    const at = loops.findIndex((loop) => loop.name === name)
    if (at >= 0) loops.splice(at)
  }
  const results: Record<string, unknown> = {}
  let emptied: Array<KeptCopy> = []
  let activeMs = 0
  const attempts: Array<AttemptUsage> = []
  let timeLimitMs: number | null = null
  const runs = new Map<string, FoldedRun & { hasResult: boolean }>()
  const subAgents = new Map<string, FoldedSubAgent>()
  const ended = new Map<string, AttemptHistory>()
  const gates: Record<string, FoldedGate> = {}
  const questions: Record<string, FoldedQuestion> = {}
  const closeQuestions = (numbers: unknown, by: Actor) => {
    if (!Array.isArray(numbers)) return
    for (const number of numbers) {
      const question = questions[number]
      if (question !== undefined) {
        questions[number] = { ...question, state: 'closed', by }
      }
    }
  }
  // The result of each gate that a person decided, by its key.
  const answers = new Map<string, unknown>()
  // The result of a stage is the result of its newest run of the entry, or
  // the answer of a gate at the entry.
  const keepResult = (name: string, entry: unknown) => {
    const answer = gateKey(name, Number(entry))
    if (answers.has(answer)) {
      results[name] = answers.get(answer)
      return
    }
    const run = [...runs.values()].findLast(
      (run) => run.stage === name && run.entry === entry,
    )
    if (run?.hasResult === true) results[name] = run.result
    else delete results[name]
  }
  const verdict = (payload: Members, given: Verdict) => {
    const name = String(payload.stage)
    verdicts[name] = given
    happened(name)
    leave(name)
    keepResult(name, payload.entry)
  }
  for (const stored of withStructure(events)) {
    const event = newest(stored)
    if (event.class !== 'process' || !isObject(event.payload)) continue
    const payload = event.payload
    let outcome: AttemptHistory['outcome'] | undefined
    switch (event.type) {
      case 'sub_agent.started':
      case 'sub_agent.finished':
      case 'sub_agent.failed':
      case 'sub_agent.cancelled': {
        const { run, attempt } = event
        if (run === undefined || attempt === undefined) break
        const execution = Number(payload.execution)
        const key = `${run}:${attempt}:${execution}`
        const child = subAgents.get(key)
        if (event.type === 'sub_agent.started') {
          if (child !== undefined) break
          subAgents.set(key, {
            run,
            attempt,
            execution,
            parent: payload.parent === null ? null : Number(payload.parent),
            ...(typeof payload.name === 'string' && { name: payload.name }),
            ...(typeof payload.model === 'string' && { model: payload.model }),
            startedAt: event.at,
            status: 'running',
          })
        } else if (child?.status === 'running') {
          subAgents.set(key, {
            ...child,
            status:
              event.type === 'sub_agent.finished'
                ? 'finished'
                : event.type === 'sub_agent.failed'
                  ? 'failed'
                  : 'cancelled',
            durationMs: Number(payload.duration_ms),
          })
        }
        break
      }
      case 'task.created':
        course = typeof payload.start === 'string' ? payload.start : null
        needs = Array.isArray(payload.needs) ? payload.needs.map(String) : []
        break
      case 'task.blocked':
        state = 'blocked'
        break
      case 'task.unblocked':
        state = 'open'
        break
      case 'stage.entered':
        stage = String(payload.stage)
        visits[stage] = Number(payload.entry)
        happened(stage)
        break
      case 'loop.round_started': {
        const name = String(payload.loop)
        rounds[name] = Number(payload.round)
        leave(name)
        // Every stage inside the loop is open again in a new round. A new
        // entry finds them open already.
        if (Number(payload.round) > 1) {
          for (const opened of inside.get(name) ?? []) delete verdicts[opened]
          // From the round after a move into the loop on, the whole loop is
          // on the course.
          if (
            course !== null &&
            graph?.stage(course)?.loops.some((loop) => loop.name === name) ===
              true
          ) {
            course = name
          }
          for (const stage of graph?.stages ?? []) {
            if (stage.loops.some((loop) => loop.name === name)) {
              delete verdicts[stage.name]
            }
          }
        }
        const stages = new Set<string>()
        inside.set(name, stages)
        loops.push({ name, inside: stages })
        break
      }
      case 'run.queued':
        if (event.run === undefined) break
        runs.set(event.run, {
          stage: String(payload.stage),
          entry: Number(payload.entry),
          kind: payload.kind as FoldedRun['kind'],
          state: 'queued',
          reason: null,
          activeMs: 0,
          result: null,
          over: false,
          attempt: null,
          holder: null,
          usage: null,
          lostAttempts: 0,
          giveBacks: 0,
          nextTry: null,
          timeLimitOf: null,
          retried: false,
          hasResult: false,
        })
        break
      case 'run.spec': {
        const run = event.run === undefined ? undefined : runs.get(event.run)
        if (run === undefined || event.run === undefined) break
        runs.set(event.run, {
          ...run,
          timeLimitOf:
            payload.time_limit_of === 'run' || payload.time_limit_of === 'task'
              ? payload.time_limit_of
              : run.timeLimitOf,
        })
        break
      }
      case 'run.started': {
        const run = event.run === undefined ? undefined : runs.get(event.run)
        if (run === undefined || event.run === undefined) break
        runs.set(event.run, {
          ...run,
          state: 'running',
          attempt: event.attempt ?? null,
          holder: typeof payload.runner === 'string' ? payload.runner : null,
          usage: noUsage,
          nextTry: null,
        })
        break
      }
      case 'run.paused':
      case 'run.lease_expired': {
        const paused =
          event.type === 'run.paused' || payload.outcome === 'paused'
        const succeeded = payload.outcome === 'succeeded'
        outcome = paused ? 'paused' : succeeded ? 'succeeded' : 'lost'
        const run = event.run === undefined ? undefined : runs.get(event.run)
        const spent = Number(payload.active_ms ?? 0)
        activeMs += spent
        if (run === undefined || event.run === undefined) break
        // A pause ends the attempt and not the run, and sets back the lost
        // attempts, the give-backs and the time for a next try. The run is
        // paused while a question of it is open, and queued otherwise.
        if (paused) {
          const asks = Object.values(questions).some(
            (question) =>
              question.run === event.run && question.state === 'open',
          )
          runs.set(event.run, {
            ...run,
            state: asks ? 'paused' : 'queued',
            holder: null,
            lostAttempts: 0,
            giveBacks: 0,
            nextTry: null,
            activeMs: run.activeMs + spent,
            usage: Object.hasOwn(payload, 'usage') ? payload.usage : run.usage,
          })
          break
        }
        // When the run ends, the following run.ended gives its state.
        runs.set(event.run, {
          ...run,
          state: payload.outcome === 'queued' ? 'queued' : run.state,
          holder: null,
          lostAttempts: run.lostAttempts + (succeeded ? 0 : 1),
          activeMs: run.activeMs + spent,
          usage: Object.hasOwn(payload, 'usage') ? payload.usage : run.usage,
        })
        break
      }
      case 'run.released':
      case 'run.retried': {
        outcome = event.type === 'run.released' ? 'released' : 'retried'
        const run = event.run === undefined ? undefined : runs.get(event.run)
        const spent = Number(payload.active_ms ?? 0)
        activeMs += spent
        if (run === undefined || event.run === undefined) break
        // A give-back above the limit fails the run, which the run.ended
        // after it says.
        runs.set(event.run, {
          ...run,
          state: 'queued',
          holder: null,
          activeMs: run.activeMs + spent,
          usage: Object.hasOwn(payload, 'usage') ? payload.usage : run.usage,
          ...(event.type === 'run.released'
            ? { giveBacks: Number(payload.give_backs) }
            : { nextTry: String(payload.next_try) }),
        })
        break
      }
      case 'redirect.requested': {
        // A redirect names the task, so the fold finds its running agents.
        if (payload.result_dropped !== true) break
        for (const [id, run] of runs) {
          if (run.kind === 'agent' && run.state === 'running') {
            runs.set(id, { ...run, result: null, hasResult: false })
          }
        }
        break
      }
      case 'result.submitted': {
        // A valid result that an agent handed in is kept on its run, and a
        // later one takes its place. Removed, it is no longer kept.
        const run = event.run === undefined ? undefined : runs.get(event.run)
        if (run === undefined || event.run === undefined) break
        runs.set(event.run, {
          ...run,
          result: Object.hasOwn(payload, 'result') ? payload.result : null,
        })
        break
      }
      case 'run.ended': {
        outcome = payload.state as PayloadOf<'run.ended'>['state']
        const run = event.run === undefined ? undefined : runs.get(event.run)
        const spent = Number(payload.active_ms ?? 0)
        activeMs += spent
        // A result by hand sets the task open, and the walk judges it.
        if (payload.reason === 'by_hand') {
          state = 'open'
          reason = null
        }
        if (run === undefined || event.run === undefined) break
        const hasResult = Object.hasOwn(payload, 'result')
        // A claimed run that a change cancelled, and an agent run that the
        // last refused result failed, are not yet known to be over: the
        // runner still holds its attempt until run.over. A run that was
        // queued again after an attempt has no runner, and a cancel makes it
        // over at once, and so does a paused run. Why the engine as the
        // actor: a runner can also report `result_invalid`, and its own
        // report ends the attempt.
        const over = !(
          (payload.state === 'cancelled' &&
            run.state !== 'queued' &&
            run.state !== 'paused') ||
          (run.kind === 'agent' &&
            payload.reason === 'result_invalid' &&
            event.actor.kind === 'engine')
        )
        runs.set(event.run, {
          ...run,
          holder: over ? null : run.holder,
          usage: Object.hasOwn(payload, 'usage') ? payload.usage : run.usage,
          state: String(payload.state),
          reason: typeof payload.reason === 'string' ? payload.reason : null,
          activeMs: run.activeMs + spent,
          result: hasResult ? payload.result : null,
          over,
          hasResult,
          // The engine fails a run with `budget_time` only when it would be
          // queued again and its task has no time left: a stop at the limit
          // of the task.
          timeLimitOf:
            payload.reason === 'budget_time' && event.actor.kind === 'engine'
              ? 'task'
              : run.timeLimitOf,
        })
        // The walk keeps the result of a run that succeeded before it reads
        // anything of it: while the task is open and stands at the entry of
        // the run, and the stage has no verdict yet.
        if (
          state === 'open' &&
          payload.state === 'succeeded' &&
          stage === run.stage &&
          visits[run.stage] === run.entry &&
          !Object.hasOwn(verdicts, run.stage)
        ) {
          keepResult(run.stage, run.entry)
          // A new result of the stage ends what a removal of its last one
          // stopped.
          emptied = emptied.filter(
            (copy) => copy.what !== 'result' || copy.stage !== run.stage,
          )
        }
        break
      }
      case 'run.over': {
        // An attempt that a change ended is over, and the time above what
        // run.ended counted counts for the task.
        const run = event.run === undefined ? undefined : runs.get(event.run)
        const spent = Number(payload.active_ms ?? 0)
        activeMs += spent
        if (run === undefined || event.run === undefined) break
        const key = `${event.run}:${event.attempt}`
        const prior = ended.get(key)
        if (prior)
          ended.set(key, { ...prior, activeMs: prior.activeMs + spent })
        runs.set(event.run, {
          ...run,
          holder: null,
          over: true,
          activeMs: run.activeMs + spent,
        })
        break
      }
      case 'stage.skipped':
        verdicts[String(payload.stage)] = 'skipped'
        happened(String(payload.stage))
        break
      case 'stage.passed':
        verdict(payload, 'passed')
        break
      case 'stage.not_passed':
        verdict(payload, 'not_passed')
        break
      case 'gate.opened':
        state = 'waiting'
        gates[gateKey(String(payload.gate), Number(payload.entry))] = {
          state: 'open',
          digest: String(payload.digest),
          role: String(payload.role),
          deadline: String(payload.deadline),
        }
        break
      case 'gate.answered': {
        const name = String(payload.gate)
        const key = gateKey(name, Number(payload.entry))
        const opened = gates[key]
        if (opened === undefined) break
        gates[key] = {
          ...opened,
          state: String(payload.state),
          by: event.actor,
          board: payload.board as NonNullable<FoldedGate['board']>,
          shown: payload.shown as NonNullable<FoldedGate['shown']>,
          ...(typeof payload.note === 'string' ? { note: payload.note } : {}),
          ...(Object.hasOwn(payload, 'payload')
            ? { payload: payload.payload }
            : {}),
        }
        // The answer is the result of the gate, which the walk keeps before
        // it reads anything of it, as after a run that succeeded.
        state = 'open'
        answers.set(
          key,
          gateResult(
            payload.state as PayloadOf<'gate.answered'>['state'],
            payload.payload,
          ),
        )
        keepResult(name, payload.entry)
        emptied = emptied.filter(
          (copy) => copy.what !== 'result' || copy.stage !== name,
        )
        break
      }
      case 'gate.closed': {
        // A closed gate has no verdict and no result.
        const key = gateKey(String(payload.gate), Number(payload.entry))
        const opened = gates[key]
        if (opened !== undefined) gates[key] = { ...opened, state: 'closed' }
        break
      }
      case 'gate.expired': {
        const key = gateKey(String(payload.gate), Number(payload.entry))
        const opened = gates[key]
        if (opened === undefined) break
        // An expired gate has no result, so the results keep what an
        // earlier entry left.
        gates[key] = { ...opened, state: 'expired' }
        state = 'open'
        break
      }
      case 'question.asked': {
        // An open question makes its run and the task wait.
        const run = event.run === undefined ? undefined : runs.get(event.run)
        if (run === undefined || event.run === undefined) break
        questions[String(payload.number)] = {
          run: event.run,
          state: 'open',
          ...(Array.isArray(payload.to) ? { to: payload.to.map(String) } : {}),
        }
        runs.set(event.run, { ...run, state: 'waiting' })
        state = 'waiting'
        break
      }
      case 'question.answered':
      case 'question.skipped': {
        // The question closes. When no question of its run is open any more,
        // a waiting run is running again, a paused run is queued again, and
        // a task that waits for no question and no gate is open.
        const number = String(payload.number)
        const question = questions[number]
        if (question === undefined) break
        questions[number] = {
          ...question,
          state: event.type === 'question.answered' ? 'answered' : 'skipped',
          by: event.actor,
        }
        const open = Object.values(questions).filter(
          ({ state }) => state === 'open',
        )
        const run = runs.get(question.run)
        if (
          (run?.state === 'waiting' || run?.state === 'paused') &&
          !open.some((other) => other.run === question.run)
        ) {
          runs.set(question.run, {
            ...run,
            state: run.state === 'waiting' ? 'running' : 'queued',
          })
        }
        // An older move left questions open on a run that no longer waits.
        if (
          state === 'waiting' &&
          !open.some((other) => {
            const state = runs.get(other.run)?.state
            return state === 'waiting' || state === 'paused'
          }) &&
          !Object.values(gates).some((gate) => gate.state === 'open')
        ) {
          state = 'open'
        }
        break
      }
      case 'task.needs_decision':
        state = 'needs_decision'
        reason = String(payload.reason)
        break
      case 'task.finished':
        state = 'finished'
        break
      case 'task.retried': {
        // The walk queues a new run of the entry of the retried run.
        state = 'open'
        reason = null
        const run = runs.get(String(payload.run))
        if (run !== undefined) {
          runs.set(String(payload.run), { ...run, retried: true })
        }
        break
      }
      case 'background.armed':
        // Only a blocked task needs a decision for `engine_fault`.
        if (state === 'needs_decision' && reason === 'engine_fault') {
          state = 'blocked'
          reason = null
        }
        break
      case 'budget.raised':
        timeLimitMs = Number(payload.new_ms)
        // A task that needed a decision for its time budget goes on.
        if (state === 'needs_decision' && reason === 'budget_time') {
          state = 'open'
          reason = null
        }
        break
      case 'task.cancelled':
        closeQuestions(payload.questions, event.actor)
        state = 'cancelled'
        reason = null
        break
      case 'payload.removed':
        if (Array.isArray(payload.emptied)) {
          const copies = payload.emptied as ReadonlyArray<KeptCopy>
          emptied.push(...copies)
          // Why here and not only through the removed event: a removal of
          // result.submitted also empties the result that a run.ended which
          // stays holds.
          for (const copy of copies) {
            if (copy.what === 'result') delete results[copy.stage]
            const run = copy.what === 'run_result' && runs.get(copy.run)
            if (run) {
              runs.set(copy.run, { ...run, result: null, hasResult: false })
            }
          }
        }
        break
      case 'task.moved': {
        closeQuestions(payload.questions, event.actor)
        // The move decided every removed title, body and result.
        emptied = decideAll(emptied)
        state = 'open'
        reason = null
        stage = null
        course = String(payload.to)
        for (const name of Object.keys(verdicts)) delete verdicts[name]
        const target = graph?.stage(course)
        if (target !== undefined) {
          Object.assign(verdicts, movedVerdicts(graph as ProcessGraph, target))
        }
        // The task left every loop that it was inside, and what it did in
        // them opens nothing in a later round.
        loops.splice(0)
        inside.clear()
        break
      }
    }
    const { run, attempt } = event
    if (run !== undefined && attempt !== undefined && outcome !== undefined) {
      const key = `${run}:${attempt}`
      // Why the first end: a lease expiry or a give-back can also end the run.
      if (ended.has(key)) continue
      const current = runs.get(run)
      let coverage: AttemptHistory['coverage'] = null
      let source: AttemptHistory['source'] = null
      if (current?.kind === 'agent' && payload.usage !== undefined) {
        const usage = payload.usage as Usage
        const known = usage.tokens.length > 0 || usage.cost !== undefined
        // Why the holder after the end: the engine also writes run.ended
        // when a runner reports that it used the last of the task's time.
        const cut =
          event.type === 'run.lease_expired' || current.holder !== null
        source = known ? 'harness' : null
        coverage = !known
          ? 'unknown'
          : cut || usage.partial
            ? 'partial'
            : 'complete'
        attempts.push({ run, attempt, source, coverage, usage })
      }
      ended.set(key, {
        activeMs: Number(payload.active_ms ?? 0),
        outcome,
        source,
        coverage,
      })
    }
  }
  const usage = taskUsage(attempts)
  return {
    state,
    reason,
    needs,
    stage,
    course,
    visits,
    verdicts,
    rounds,
    results,
    emptied,
    activeMs,
    usage,
    history: {
      activeMs,
      tokens: usage.tokens,
      usd: usage.usd,
      attempts: [...ended.values()],
    },
    timeLimitMs,
    runs: Object.fromEntries(
      [...runs].map(([id, { hasResult: _, ...run }]) => [id, run]),
    ),
    subAgents: [...subAgents.values()].map((child) =>
      child.status === 'running' && ended.has(`${child.run}:${child.attempt}`)
        ? { ...child, status: 'unconfirmed' }
        : child,
    ),
    gates,
    questions,
  }
}

const processEvents = (on: Statements, task: string) =>
  Effect.map(
    on.query(
      `select ${eventColumns} from events
      where task = $1 and class = 'process' order by position`,
      [task],
    ),
    (rows) => rows.map(eventOf),
  )

/** The process events alone give historical use, without a definition or a live runner. */
export const inspectUsage = ownerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    Effect.gen(function* () {
      const events = yield* processEvents(yield* Database, task)
      if (events.length === 0) {
        return yield* new NotFoundError({
          what: 'task',
          id: task,
          message: `no task has the id ${task}`,
        })
      }
      return foldEvents(events).history
    }),
)

/**
 * Folds the process events of a task, as the database holds them. A task
 * that is not there folds to what no event gives, and so does a text with a
 * zero character, which names no task.
 */
export const foldTask = storeInput(
  Schema.Struct({ task: Name.task }),
  (_on: Statements, task: string) => ({ task }),
  Effect.fnUntraced(function* (
    { task }: { readonly task: string },
    on: Statements,
  ) {
    const events = yield* processEvents(on, task)
    const [row] = yield* on.query(
      'select project, definition_version from tasks where id = $1',
      [task],
    )
    const snapshot =
      row === undefined
        ? undefined
        : yield* loadDefinition(
            on,
            String(row.project),
            Number(row.definition_version),
          ).pipe(Effect.orDie)
    return foldEvents(
      events,
      snapshot === undefined ? undefined : graphOf(snapshot),
    )
  }),
  () => Effect.succeed(foldEvents([], undefined)),
)
