import { assert } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { appendEvents } from '../../src/runs/append.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { checkLeases } from '../../src/runs/leases.ts'
import { inspectExecution } from '../../src/runs/recovery.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { createProjectAndTask, queuedRun } from './engine.ts'
import { driftOfTask } from './fold.ts'
import { claim } from './runner.ts'
import { withStore } from './store.ts'

const Step = Schema.Union([
  Schema.Literals(['claim', 'check', 'verify stop']),
  Schema.Tuple([
    Schema.Literals(['heartbeat', 'write']),
    Schema.Literals([1, 2]),
  ]),
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
])
export type Step = typeof Step.Type

// Predict the whole history before making a call. Only a check can take
// authority away; time alone cannot. A second loss needs a decision.
export const predict = (steps: readonly Step[]) => {
  let now = 0
  let lastCheck = 0
  let valid = steps[0] === 'check'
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
      if (now - lastCheck > 10_000) valid = false
      lastCheck = now
      if (deadline !== null && now >= deadline) {
        deadline = null
        pending = true
      }
    } else if (step === 'verify stop') {
      if (!pending) valid = false
      pending = false
    } else {
      const [operation, target] = step
      if (target > attempt) valid = false
      if (target < attempt) refusal = 'superseded'
      else if (deadline === null) refusal = 'ended'
      else if (operation === 'heartbeat') deadline = now + 60_000
      else writes.push(target)
    }
    return {
      step,
      attempt,
      available,
      refusal,
      deadline,
      writes: [...writes],
      valid,
    }
  })
}

const fault = 'attribute final write to current attempt'
const Scenario = Schema.Struct({
  version: Schema.Literal(1),
  initial: Schema.Struct({
    run: Schema.Literal('queued'),
    timeMs: Schema.Literal(0),
    retries: Schema.Literal(1),
  }),
  seed: Schema.NullOr(Schema.Int),
  schedule: Schema.Literal('serial'),
  operations: Schema.Array(Step),
  fault: Schema.Literal(fault),
  rule: Schema.Literal('retry cannot restore write authority'),
  expected: Schema.Literal('superseded'),
  observed: Schema.Literal('stored'),
})

const obsoleteWrite = (steps: readonly Step[]) => {
  const end = predict(steps).at(-1)
  return (
    end?.valid &&
    end.deadline !== null &&
    Array.isArray(end.step) &&
    end.step[0] === 'write' &&
    end.refusal === 'superseded'
  )
}

// Keep the failing send fixed. Restart after each deletion because a later
// deletion can make an earlier operation redundant.
export const minimize = (steps: readonly Step[]) => {
  for (let i = 0; i < steps.length - 1; ) {
    const candidate = steps.toSpliced(i, 1)
    if (obsoleteWrite(candidate)) {
      steps = candidate
      i = 0
    } else i++
  }
  return steps
}

export const decodeScenario = (input: unknown) => {
  const scenario = Schema.decodeUnknownSync(Scenario)(input, {
    onExcessProperty: 'error',
  })
  if (!obsoleteWrite(scenario.operations))
    throw new Error('Expected a superseded write during a live retry')
  return scenario
}

const assumptions =
  'One queued agent run at 0 ms, one automatic retry, working storage, advancing time (ms), checks and claims delivered in order, verified stop before retry, no owner intervention'

export const replay = (steps: readonly Step[], injected?: typeof fault) =>
  withStore(() =>
    Effect.gen(function* () {
      const history = predict(steps)
      const db = yield* Database
      const { task } = yield* createProjectAndTask
      const run = yield* queuedRun(task)
      for (const [index, expected] of history.entries()) {
        const { step, attempt, available, refusal, deadline, writes } = expected
        const misattribute = injected === fault && index === history.length - 1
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
              attempt: misattribute ? attempt : target,
              key,
              events: [{ type: 'agent.message', payload: { text: key } }],
            }).pipe(
              Effect.catchTag('AttemptRefusedError', (error) =>
                Effect.succeed(error.why),
              ),
            )
            if (misattribute) {
              assert.strictEqual(refusal, 'superseded', trace)
              assert.deepStrictEqual(result, { stored: true }, trace)
            } else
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
          misattribute ? [...writes, attempt] : writes,
          trace,
        )
        assert.deepStrictEqual(yield* driftOfTask(db, task), [], trace)
      }
    }).pipe(
      Effect.onError(() => Effect.logError(assumptions, JSON.stringify(steps))),
    ),
  )
