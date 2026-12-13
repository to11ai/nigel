import { Effect } from 'effect'
import { Admission } from '../runs/admission.ts'
import { outstandingExecutions } from '../runs/executions.ts'
import { inspectExecution, inspectionDelay } from '../runs/recovery.ts'
import { defaults } from '../store/defaults.ts'

/** Read-only provider checks run outside the task lock. Only complete coverage
 * can turn absence into proof. A stalled check supplies no evidence. */
export const reinspectExecution = Effect.fnUntraced(function* (
  execution: { readonly run: string; readonly attempt: number },
  probe: Effect.Effect<{
    readonly groups: 'unknown' | 'occupied' | 'absent'
    readonly coverage: 'complete' | 'group_only'
  }>,
) {
  const admission = yield* Admission
  const matches = (other: typeof execution) =>
    other.run === execution.run && other.attempt === execution.attempt
  const check = Effect.gen(function* () {
    const current = (yield* outstandingExecutions).find(matches)
    if (
      !current?.terminationPending ||
      current.held ||
      (yield* admission.starting).some(matches)
    )
      return { stale: true } as const
    const result = yield* probe.pipe(
      Effect.timeoutOption(defaults.plugins.cleanupMs),
    )
    const evidence =
      result._tag === 'None'
        ? 'unknown'
        : result.value.groups !== 'absent'
          ? result.value.groups
          : result.value.coverage === 'complete'
            ? 'verified_stop'
            : 'groups_absent'
    return yield* inspectExecution({ ...execution, evidence })
  })
  const first = yield* check
  if (!('retryAfterMs' in first) || !first.retryAfterMs) return first
  let delay = first.retryAfterMs
  while (delay > 0) {
    yield* Effect.sleep(delay)
    delay = yield* inspectionDelay(execution)
  }
  return yield* check
})
