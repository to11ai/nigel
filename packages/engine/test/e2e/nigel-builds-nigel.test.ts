import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { acceptanceFakes } from '../helpers/acceptance.ts'
import { approve, newTask, readOpenGate, signal } from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { applyFiles, named } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'
import { storeMissing } from '../helpers/stored.ts'
import { timed } from '../helpers/timing.ts'

it.effect(
  'an issue goes from triage to a met outcome',
  () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const {
          files,
          task,
          harness,
          sandbox,
          secrets,
          merged,
          problems,
          script,
        } = yield* acceptanceFakes()
        // Why before apply: the snapshot digest must cover the fake destination.
        const definition = Object.fromEntries(
          Object.entries(files).map(([path, text]) => [
            path,
            text.replaceAll('to11ai/nigel', 'acme/api'),
          ]),
        )
        const { project } = yield* applyFiles(named(definition, 'api'))
        const { id } = yield* createTask(newTask(project, task))
        const options = {
          provider: () => sandbox,
          secrets,
        }
        let interrupted: unknown
        const runner = yield* runWithFakes((turn, message, session) => {
          const steps = script(turn, message, session)
          if (session.env.NIGEL_STAGE === 'triage')
            steps.unshift({ type: 'say', text: 'Checking expiry.' })
          if (session.env.NIGEL_STAGE !== 'plan_review') return steps
          interrupted = steps
          return [{ type: 'hang' }]
        }, options)
        yield* untilTask(id, () => interrupted !== undefined).pipe(
          timed('e2e.review'),
        )
        const stopping = yield* Effect.forkChild(runner.stop)
        yield* TestClock.adjust(16000)
        yield* Fiber.join(stopping)
        yield* runWithFakes([], { ...options, adapter: () => harness }).pipe(
          timed('e2e.restart'),
        )
        const paused = untilTask(
          id,
          (t) => t.state === 'waiting' || t.state === 'needs_decision',
        )
        const planned = yield* paused.pipe(timed('e2e.plan'))
        assert.equal(planned.stage, 'plan_approval')
        const reviews = [...runner.sessions, ...harness.record].filter(
          (s) => s.env.NIGEL_STAGE === 'plan_review',
        )
        assert.lengthOf(reviews, 3)
        const keys = reviews.map((s) => s.env.NIGEL_IDEMPOTENCY_KEY)
        assert.isString(keys[0])
        assert.equal(keys[1], keys[0])
        assert.notEqual(keys[2], keys[0])
        const high = {
          findings: [
            { severity: 'high', detail: 'Specify the expiry status.' },
          ],
        }
        assert.deepStrictEqual(interrupted, [
          { type: 'call', name: 'submit_result', args: { result: high } },
        ])
        const runs = Object.values(planned.runs).filter(
          (r) => r.stage === 'plan_review',
        )
        assert.deepStrictEqual(
          runs.map((r) => [r.attempt, r.result]),
          [
            [2, high],
            [1, { findings: [] }],
          ],
        )
        assert.deepInclude(planned.results.plan, {
          steps: ['Document expiry', 'Name HTTP 410'],
        })
        assert.deepInclude((yield* readOpenGate(id, 'plan_approval')).subject, {
          result: planned.results.plan,
        })
        yield* storeMissing(owner, '0.1', 'waits-for-approval')
        yield* approve(id, 'plan_approval')
        yield* untilTask(id, (t) => t.visits.correct === 1).pipe(
          timed('e2e.correction'),
        )
        const built = yield* paused.pipe(timed('e2e.deviations'))
        assert.equal(built.stage, 'deviations')
        assert.deepStrictEqual(
          harness.record
            .filter((s) => s.env.NIGEL_STAGE === 'requirements_review')
            .map(({ env }) => [env.HEAD_COMMIT, env.HANDOFF]),
          [
            ['b'.repeat(40), 'false'],
            ['c'.repeat(40), 'true'],
          ],
        )
        assert.deepInclude(
          Object.values(built.runs).find((r) => r.stage === 'review_verdict')
            ?.result,
          { verdict: 'correct', sources: ['requirements_review'] },
        )
        assert.deepInclude(built.results.review_verdict, {
          verdict: 'pass',
          sources: [],
        })
        const gate = yield* readOpenGate(id, 'deviations')
        assert.deepInclude((gate.subject as { result: object }).result, {
          round: 2,
          head: 'c'.repeat(40),
        })
        yield* approve(id, 'deviations')
        assert.equal((yield* paused.pipe(timed('e2e.merge'))).stage, 'merged')
        yield* signal(id, 'merged', merged)
        const end = yield* untilTask(
          id,
          (t) => t.state === 'finished' || t.state === 'needs_decision',
        ).pipe(timed('e2e.outcome'))
        assert.equal(end.state, 'finished')
        assert.deepInclude(end.rounds, { planning: 2, build: 2 })
        assert.deepInclude(end.visits, {
          triage: 1,
          plan_approval: 1,
          implement: 2,
          check: 2,
          measure: 2,
          standards_review: 2,
          requirements_review: 2,
          correct: 1,
          answer: 1,
          deviations: 1,
          verify_merge: 1,
          outcome: 1,
        })
        assert.deepInclude(end.results.verify_merge, {
          verified: true,
          ...merged,
          tree: 'e'.repeat(40),
        })
        assert.deepInclude(end.results.outcome, {
          verdict: 'met',
          landed: 'f'.repeat(40),
        })
        assert.deepStrictEqual(problems(), [])
        yield* storeMissing(owner, '0.1', 'issue-to-merged')
      }),
    ),
  30_000,
)
