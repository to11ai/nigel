import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { appendEvents } from '../../src/runs/append.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { checkLeases } from '../../src/runs/leases.ts'
import { inspectExecution } from '../../src/runs/recovery.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { createProjectAndTask, queuedRun } from '../helpers/engine.ts'
import { driftOfTask } from '../helpers/fold.ts'
import { claim } from '../helpers/runner.ts'
import { withStore } from '../helpers/store.ts'

type Step =
  | 'claim'
  | 'check'
  | 'verify stop'
  | ['heartbeat' | 'write', 1 | 2]
  | number

// Numbers advance the clock in milliseconds. Checks stay at most two
// intervals apart, so only the initial check (before any claim) is late.
const until = (elapsed: number): Step[] => {
  const steps: Step[] = []
  while (elapsed > 10_000) {
    steps.push(10_000, 'check')
    elapsed -= 10_000
  }
  return [...steps, elapsed]
}

// Predict the whole history before making a call. Only a check can take
// authority away; time alone cannot. A second loss needs a decision.
const predict = (steps: Step[]) => {
  let now = 0
  let attempt = 0
  let deadline: number | null = null
  let pending = false
  const writes: number[] = []
  return steps.map((step) => {
    const available = deadline === null && !pending && attempt < 2
    let refusal: 'superseded' | 'ended' | undefined
    if (typeof step === 'number') {
      now += step
    } else if (step === 'claim') {
      if (available) {
        attempt++
        deadline = now + 60_000
      }
    } else if (step === 'check') {
      if (deadline !== null && now >= deadline) {
        deadline = null
        pending = true
      }
    } else if (step === 'verify stop') {
      pending = false
    } else {
      const [operation, target] = step
      if (target < attempt) refusal = 'superseded'
      else if (deadline === null) refusal = 'ended'
      else if (operation === 'heartbeat') deadline = now + 60_000
      else writes.push(target)
    }
    return { step, attempt, available, refusal, deadline, writes: [...writes] }
  })
}

const assumptions =
  'One queued agent run at 0 ms, one automatic retry, working storage, advancing time (ms), checks and claims delivered in order, verified stop before retry, no owner intervention'

const replay = (steps: Step[]) =>
  withStore(() =>
    Effect.gen(function* () {
      const history = predict(steps)
      const db = yield* Database
      const { task } = yield* createProjectAndTask
      const run = yield* queuedRun(task)
      for (const [index, expected] of history.entries()) {
        const { step, attempt, available, refusal, deadline, writes } = expected
        const trace = `${assumptions}\n${JSON.stringify(steps.slice(0, index + 1))}`
        if (typeof step === 'number') {
          yield* TestClock.adjust(step)
        } else if (step === 'claim') {
          const result = yield* claim()
          if (available) assert.deepInclude(result, { run, attempt }, trace)
          else assert.isUndefined(result, trace)
        } else if (step === 'check') {
          yield* checkLeases()
        } else if (step === 'verify stop') {
          assert.deepStrictEqual(
            yield* inspectExecution({
              run,
              attempt,
              evidence: 'verified_stop',
            }),
            { verified: true },
            trace,
          )
        } else {
          const [operation, target] = step
          if (operation === 'heartbeat') {
            const [answer] = yield* heartbeat({
              attempts: [{ run, attempt: target, activeMs: 0 }],
            })
            assert.deepInclude(
              answer,
              refusal ? { alive: false, why: refusal } : { alive: true },
              trace,
            )
          } else {
            const key = `message-${index}`
            const result = yield* appendEvents({
              run,
              attempt: target,
              key,
              events: [{ type: 'agent.message', payload: { text: key } }],
            }).pipe(
              Effect.catchTag('AttemptRefusedError', (error) =>
                Effect.succeed(error.why),
              ),
            )
            assert.deepStrictEqual(result, refusal ?? { stored: true }, trace)
          }
        }

        // The fold sees neither heartbeat deadlines nor stream messages.
        const failed = deadline === null && attempt === 2
        const [row] = yield* db.query(
          `select r.state, r.attempt, r.deadline, r.holder, r.reason, t.state as task
             from runs r join tasks t on t.id = r.task where r.id = $1`,
          [run],
        )
        assert.deepStrictEqual(
          row,
          {
            state: deadline !== null ? 'running' : failed ? 'failed' : 'queued',
            attempt: attempt || null,
            deadline: deadline === null ? null : new Date(deadline),
            holder: deadline === null ? null : 'runner-1',
            reason: failed ? 'runner_lost' : null,
            task: failed ? 'needs_decision' : 'open',
          },
          trace,
        )
        const events = yield* readThread(db, task)
        assert.deepStrictEqual(
          events
            .filter((e) => e.type === 'agent.message')
            .map((e) => e.attempt),
          writes,
          trace,
        )
        assert.deepStrictEqual(yield* driftOfTask(db, task), [], trace)
      }
    }).pipe(
      Effect.onError(() => Effect.logError(assumptions, JSON.stringify(steps))),
    ),
  )

// Small counterexample when a write is attributed to the newest attempt
// instead of checking the attempt that sent it.
it.effect('retry cannot restore write authority to the first attempt', () =>
  replay([
    'check',
    'claim',
    ...until(60_000),
    'check',
    'verify stop',
    'claim',
    ['write', 1],
  ]),
)

for (const at of [59_999, 60_000, 60_001]) {
  for (const first of ['heartbeat', 'check'] as const) {
    it.effect(
      `${first} first at ${at} ms, then both attempts are abandoned`,
      () => {
        // Keep the last routine check before all three race times.
        const before: Step[] = [
          'check',
          'claim',
          ...until(55_000),
          'check',
          at - 55_000,
          ['write', 1],
        ]
        assert.strictEqual(
          predict(before).at(-1)?.deadline,
          60_000,
          JSON.stringify(before),
        )
        const race: Step[] =
          first === 'heartbeat'
            ? [['heartbeat', 1], 'check']
            : ['check', ['heartbeat', 1]]
        return replay([
          ...before,
          ...race,
          ['write', 1],
          'claim',
          ...until(60_000),
          'check',
          ['write', 1],
          'claim',
          'verify stop',
          'claim',
          ['write', 1],
          ['write', 2],
          5000,
          ['heartbeat', 2],
          5000,
          'check',
          ['heartbeat', 1],
          ...until(55_000),
          'check',
          ['write', 2],
          'verify stop',
          'claim',
        ])
      },
    )
  }
}
