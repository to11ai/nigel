import { AsyncLocalStorage } from 'node:async_hooks'
import { performance } from 'node:perf_hooks'
import { Effect, Exit } from 'effect'
import type {
  PostgresReason,
  RunnerClaims,
  RunnerPhase,
  Step,
  WaitClaims,
} from '../../../../scripts/checkpoint.ts'
import type { FoldedTask } from '../../src/engine/fold.ts'

type Phase =
  | 'setup'
  | 'remove'
  | 'scan'
  | 'fold'
  | 'drop'
  | 'e2e.review'
  | 'e2e.restart'
  | 'e2e.plan'
  | 'e2e.correction'
  | 'e2e.deviations'
  | 'e2e.merge'
  | 'e2e.outcome'
interface Span {
  phase: Phase
  start: number
  ms: number | null
  outcome: 'completed' | 'interrupted' | 'failed' | null
}

export interface Timing {
  spans: Span[]
  omitted: number
  postgres?: { phase: 'initdb' | 'start'; reason: PostgresReason }
  checkpoint?: {
    step: Step
    stage: string | null
    run: string | null
    attempt: number | null
    runnerClaims?: RunnerClaims
    progress?: {
      entry: number | null
      phase: RunnerPhase | null
      verdict: string | null
      observation: 'gate' | 'stop' | null
    }
  }
  wait?: {
    phase: 'initial' | 'completion'
    sessions: number
    entered: number | null
    returned: number | null
    claims?: WaitClaims
    events: string[]
  }
}

declare module 'vitest' {
  interface TaskMeta {
    timing?: Timing
  }
}

// Why per async context: a timed-out effect can outlive its test.
export const currentTiming = new AsyncLocalStorage<Timing>()

// Use the existing poll, never a later read after the runner has moved on.
export function mark(
  step: Step,
  task: FoldedTask,
  phases?: ReadonlyMap<string, RunnerPhase>,
) {
  const timing = currentTiming.getStore()
  if (!timing) return
  const runs = Object.entries(task.runs)
  const latest = runs.at(-1)
  const run = latest?.[1]
  timing.checkpoint = {
    step,
    stage: task.stage,
    run: run?.stage === task.stage ? run.state : null,
    attempt: run?.stage === task.stage ? run.attempt : null,
  }
  if (!phases) return
  const entry = (task.stage && task.visits[task.stage]) || null
  const verdictEntry = step === 'reviews.entry2Stop' ? 2 : 1
  const verdict = runs.findLast(
    ([, r]) => r.stage === 'review_verdict' && r.entry === verdictEntry,
  )
  timing.checkpoint.progress = {
    entry,
    phase:
      latest &&
      run?.stage === task.stage &&
      run.entry === entry &&
      run.state !== 'queued' &&
      run.attempt !== null
        ? (phases.get(`${latest[0]}:${run.attempt}`) ?? null)
        : null,
    verdict: verdict?.[1].state ?? null,
    observation:
      task.state === 'waiting'
        ? 'gate'
        : task.state === 'needs_decision'
          ? 'stop'
          : null,
  }
}

export function observed(
  step: Step,
  ready: (task: FoldedTask) => boolean,
  phases?: ReadonlyMap<string, RunnerPhase>,
) {
  return (task: FoldedTask) => {
    mark(step, task, phases)
    const reached = ready(task)
    if (reached) clearCheckpoint()
    return reached
  }
}

export function clearCheckpoint() {
  const timing = currentTiming.getStore()
  if (timing) delete timing.checkpoint
}

export const timed =
  (phase: Phase) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const timing = currentTiming.getStore()
      if (!timing) return effect
      if (timing.spans.length >= 16) {
        timing.omitted++
        return effect
      }
      const start = performance.now()
      const span: Span = {
        phase,
        start: Math.round(performance.timeOrigin + start),
        ms: null,
        outcome: null,
      }
      timing.spans.push(span)
      return effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            span.ms = Math.round(performance.now() - start)
            span.outcome = Exit.isSuccess(exit)
              ? 'completed'
              : Exit.hasInterrupts(exit)
                ? 'interrupted'
                : 'failed'
          }),
        ),
      )
    })
