import { Effect, type Latch } from 'effect'
import type { RunnerPhase } from '../../../../scripts/checkpoint.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Admission } from '../../src/runs/admission.ts'
import { runWithFakes } from '../helpers/execution.ts'

export const factoryRunner = Effect.fnUntraced(function* (
  steps: Parameters<typeof runWithFakes>[0],
  options: NonNullable<Parameters<typeof runWithFakes>[1]>,
  settled?: Latch.Latch,
) {
  const phases = new Map<string, RunnerPhase>()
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
      const reply = Effect.map(form.claim(input), (claim) => {
        if (claim) phases.set(`${claim.run}:${claim.attempt}`, 'received')
        return claim
      })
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
        const reply = yield* form.end(input)
        phases.set(key, 'returned')
        return reply
      }),
  }
  const runner = yield* Effect.provideService(
    runWithFakes(steps, { ...options, overrides }),
    Admission,
    tracked,
  )
  return { ...runner, phases }
})
