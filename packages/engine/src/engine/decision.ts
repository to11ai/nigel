// The one way into "needs decision" (see Tasks and the thread in
// docs/design/tasks-and-process.md). It ends the live runs of the task.

import { Effect } from 'effect'
import type { PayloadOf } from '../store/event-types.ts'
import type { TaskContext } from '../store/with-task.ts'
import { skipRunQuestions } from './end-questions.ts'
import { endLiveRuns, engine } from './enter.ts'
import type { DecisionReason } from './state.ts'

/**
 * Ends the live runs of the task, sets it to need a decision with its reason, and appends
 * `task.needs_decision` with the reason, the stage that it is at, and what
 * the reason needs: the rounds of a loop that used them up, the subject
 * of an approval that is not there or the faults of declared files.
 */
export const needDecision = Effect.fnUntraced(function* (
  context: TaskContext,
  reason: DecisionReason,
  stage: string | undefined,
  more: Pick<
    PayloadOf<'task.needs_decision'>,
    'rounds' | 'subject' | 'files'
  > = {},
) {
  yield* skipRunQuestions(context, undefined, 'run_ended')
  yield* endLiveRuns(context, 'needs_decision')
  yield* context.save({ state: 'needs_decision', reason })
  yield* context.append({
    type: 'task.needs_decision',
    payload: { reason, ...(stage === undefined ? {} : { stage }), ...more },
    actor: engine,
  })
})
