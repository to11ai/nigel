import { Effect, type Latch } from 'effect'
import type { RunnerPhase } from '../../../../scripts/checkpoint.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Admission } from '../../src/runs/admission.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { currentTiming, observed } from '../helpers/timing.ts'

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
  settled?: Latch.Latch,
) {
  const phases = new Map<string, RunnerPhase>()
  const claims: Claims = { starts: 0, empty: 0, pending: false }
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
          phases.set(`${run}:${attempt}`, 'claimPending')
          return true
        }),
    ),
    forAttempt(run, attempt, refused) {
      const dispatch = admission.forAttempt(run, attempt, refused)
      return (kind, start) =>
        dispatch(kind, () => {
          if (kind !== 'sandbox') phases.set(`${run}:${attempt}`, 'executing')
          return start()
        })
    },
  })
  const form = yield* Effect.provideService(inProcess, Admission, tracked)
  const overrides: Partial<RunnerForm> = {
    ...options.overrides,
    claim(input) {
      // The runner serializes claim calls. Only a nonempty reply names an attempt.
      const reply = Effect.suspend(() => {
        claims.starts++
        claims.pending = true
        return Effect.map(form.claim(input), (claim) => {
          if (claim) phases.set(`${claim.run}:${claim.attempt}`, 'received')
          else claims.empty++
          return claim
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            claims.pending = false
          }),
        ),
      )
      return settled
        ? Effect.andThen(settled.close, reply).pipe(
            Effect.ensuring(settled.open),
          )
        : reply
    },
    end: (input) =>
      Effect.gen(function* () {
        const key = `${input.run}:${input.attempt}`
        phases.set(key, 'submitting')
        const reply = yield* (options.overrides?.end ?? form.end)(input)
        phases.set(key, 'returned')
        return reply
      }),
  }
  const runner = yield* Effect.provideService(
    runWithFakes(steps, { ...options, overrides }),
    Admission,
    tracked,
  )
  return { ...runner, phases, claims }
})
