import { assert } from '@effect/vitest'
import { Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { foldTask } from '../../src/engine/fold.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { awaiting } from '../helpers/receipts.ts'

export const nextClaim =
  /* virtual timer: start the next queued run */ TestClock.adjust(
    defaults.runner.claimMs,
  )

export const journeyReports = Effect.fnUntraced(function* (id: string) {
  const api = yield* inProcess
  const db = yield* Database
  const reports = yield* Queue.unbounded<{ run: string; attempt: number }>()
  const end: RunnerForm['end'] = (input) =>
    Effect.tap(api.end(input), () =>
      Queue.offer(reports, { run: input.run, attempt: input.attempt }),
    )

  // Why one tick per report: these journeys have one runnable stage. Only
  // its committed end can queue the next claim or put the task at a gate.
  const through = Effect.fnUntraced(function* (
    checkpoint: string,
    before?: 'plan_review' | 'correct',
  ) {
    for (let count = 0; ; count++) {
      const { run, attempt } = yield* awaiting(
        `${checkpoint} after ${count} reports`,
        Queue.take(reports),
      )
      const [task] = yield* db.query(
        `select t.state, t.stage from tasks t join runs r on r.task = t.id
         where t.id = $1 and r.id = $2 and r.attempt = $3`,
        [id, run, attempt],
      )
      assert.isDefined(task)
      if (task.state !== 'open' || task.stage === before)
        return yield* foldTask(db, id)
      yield* nextClaim
    }
  })
  return { end, through }
})
