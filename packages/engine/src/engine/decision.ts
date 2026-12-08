// The one way into "needs decision" (see A task needs a decision in the spec
// of #5). #125 adds the end of the live runs of the task.

import { Effect } from 'effect'
import type { TaskContext } from '../store/with-task.ts'
import { engine } from './enter.ts'
import type { DecisionReason } from './state.ts'

/**
 * Sets the task to need a decision with its reason, and appends
 * `task.needs_decision` with the reason and the stage that it is at.
 */
export const needDecision = Effect.fnUntraced(function* (
  context: TaskContext,
  reason: DecisionReason,
  stage: string | undefined,
) {
  yield* context.save({ state: 'needs_decision', reason })
  yield* context.append({
    type: 'task.needs_decision',
    payload: { reason, ...(stage === undefined ? {} : { stage }) },
    actor: engine,
  })
})
