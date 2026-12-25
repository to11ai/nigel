import { Effect, Queue } from 'effect'
import type { RunnerPhase } from '../../../../scripts/checkpoint.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Admission } from '../../src/runs/admission.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { currentTiming, observed } from '../helpers/timing.ts'

export const attemptKey = (run: string, attempt: number) => `${run}:${attempt}`

interface Claims {
  starts: number
  empty: number
  pending: boolean
}

export function reviewWait(claims: Claims) {
  let first: Claims | undefined
  let polls = 0
  return observed('factory.review', (task) => {
    const sample = currentTiming.getStore()?.checkpoint
    if (
      sample?.stage === 'evaluate' &&
      sample.run === 'queued' &&
      sample.attempt === null
    ) {
      first ??= { ...claims }
      sample.runnerClaims = {
        polls: ++polls,
        pendingAtFirst: first.pending,
        started: claims.starts > first.starts,
        pending: claims.pending,
        empty: claims.empty > first.empty,
      }
    } else {
      first = undefined
      polls = 0
    }
    return task.visits.standards_review === 1
  })
}

export const factoryRunner = Effect.fnUntraced(function* (
  steps: Parameters<typeof runWithFakes>[0],
  options: NonNullable<Parameters<typeof runWithFakes>[1]>,
  reports?: Queue.Queue<string | null>,
) {
  const phases = new Map<string, RunnerPhase>()
  const claims: Claims = { starts: 0, empty: 0, pending: false }
  let expected: string | undefined
  function record(run: string, attempt: number, phase: RunnerPhase) {
    const key = attemptKey(run, attempt)
    phases.set(key, phase)
    const sample = currentTiming.getStore()?.checkpoint
    if (key !== expected || !sample) return
    if (sample.progress) sample.progress.phase = phase
    // Why: admission precedes commit. Only the reply proves the attempt started.
    if (phase === 'claimPending') return
    sample.run = 'running'
    sample.attempt = attempt
    delete sample.runnerClaims
  }
  const admission = yield* Admission
  const tracked = Admission.of({
    ...admission,
    // Why admission: a claim call alone names no run and can return empty.
    select: Effect.map(
      admission.select,
      (admit) =>
        admit &&
        ((run, attempt, recovery) => {
          if (!admit(run, attempt, recovery)) return false
          record(run, attempt, 'claimPending')
          return true
        }),
    ),
    forAttempt(run, attempt, refused) {
      const dispatch = admission.forAttempt(run, attempt, refused)
      return (kind, start) =>
        dispatch(kind, () => {
          if (kind !== 'sandbox') record(run, attempt, 'executing')
          return start()
        })
    },
  })
  const form = yield* Effect.provideService(inProcess, Admission, tracked)
  const overrides: Partial<RunnerForm> = {
    ...options.overrides,
    claim(input) {
      // The runner serializes claim calls. Only a nonempty reply names an attempt.
      return Effect.suspend(() => {
        claims.starts++
        claims.pending = true
        const sample = currentTiming.getStore()?.checkpoint?.runnerClaims
        if (sample) {
          sample.started = true
          sample.pending = true
        }
        return Effect.map(form.claim(input), (claim) => {
          if (claim) record(claim.run, claim.attempt, 'received')
          else {
            claims.empty++
            if (sample) sample.empty = true
            // Why: missing approved files can stop a task during the claim itself.
            if (reports) Queue.offerUnsafe(reports, null)
          }
          return claim
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            claims.pending = false
            const sample = currentTiming.getStore()?.checkpoint?.runnerClaims
            if (sample) sample.pending = false
          }),
        ),
      )
    },
    end: (input) =>
      Effect.gen(function* () {
        const { run, attempt } = input
        record(run, attempt, 'submitting')
        const reply = yield* form.end(input)
        record(run, attempt, 'returned')
        if (reports) Queue.offerUnsafe(reports, attemptKey(run, attempt))
        return reply
      }),
  }
  const runner = yield* Effect.provideService(
    runWithFakes(steps, { ...options, overrides }),
    Admission,
    tracked,
  )
  return {
    ...runner,
    phases,
    claims,
    watch(key: string) {
      expected = key
    },
  }
})
