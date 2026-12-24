import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import type { Step } from '../../src/harness/fake.ts'
import { acceptanceFakes } from '../helpers/acceptance.ts'
import {
  approve,
  newTask,
  queuedRun,
  readOpenGate,
  signal,
} from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles, named } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'
import { storeMissing } from '../helpers/stored.ts'
import { timed } from '../helpers/timing.ts'
import { journeyReports, nextClaim } from './reports.ts'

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
        const { end: report, through } = yield* journeyReports(id)
        const accepted = yield* Deferred.make<string>()
        // Why: stopping inside the adapter's reply can cancel the sender
        // before the runner marks the turn as prompted.
        const sent = (key: string) =>
          Effect.map(Effect.fiber, (sender) => {
            sender.addObserver((exit) => {
              if (Exit.isSuccess(exit))
                Deferred.doneUnsafe(accepted, Effect.succeed(key))
            })
          })
        const options = {
          provider: () => sandbox,
          secrets,
          overrides: { end: report },
        }
        let interrupted: Step[] | undefined
        const runner = yield* runWithFakes(
          (turn, message, session) => {
            const steps = script(turn, message, session)
            if (session.env.NIGEL_STAGE === 'triage')
              steps.unshift({ type: 'say', text: 'Checking expiry.' })
            if (session.env.NIGEL_STAGE !== 'plan_review') return steps
            interrupted = steps
            return [{ type: 'hang' }]
          },
          {
            ...options,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => {
                  if (spec.env.NIGEL_STAGE !== 'plan_review') return session
                  return {
                    ...session,
                    send: (text, key) =>
                      Effect.tap(session.send(text, key), (answer) =>
                        answer === 'next_turn' ? sent(key) : Effect.void,
                      ),
                  }
                }),
            }),
          },
        )
        yield* Effect.gen(function* () {
          assert.equal(
            (yield* through('first review', 'plan_review')).stage,
            'plan_review',
          )
          const key = `${yield* queuedRun(id)}:1:message:1`
          yield* nextClaim
          assert.equal(
            yield* awaiting(`review prompt ${key}`, Deferred.await(accepted)),
            key,
          )
        }).pipe(timed('e2e.review'))
        yield* runner.stop
        yield* runWithFakes([], { ...options, adapter: () => harness }).pipe(
          timed('e2e.restart'),
        )
        const planned = yield* through('plan approval').pipe(timed('e2e.plan'))
        assert.equal(planned.stage, 'plan_approval')
        const reviews = [...runner.sessions, ...harness.record].filter(
          (s) => s.env.NIGEL_STAGE === 'plan_review',
        )
        assert.lengthOf(reviews, 3)
        assert.deepInclude(reviews[0], { interrupts: 1, ended: true })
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
        yield* nextClaim
        const correction = yield* through('correction', 'correct').pipe(
          timed('e2e.correction'),
        )
        assert.equal(correction.visits.correct, 1)
        yield* nextClaim
        const built = yield* through('deviations').pipe(timed('e2e.deviations'))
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
        yield* nextClaim
        assert.equal(
          (yield* through('merge').pipe(timed('e2e.merge'))).stage,
          'merged',
        )
        yield* signal(id, 'merged', merged)
        yield* nextClaim
        const end = yield* through('outcome').pipe(timed('e2e.outcome'))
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
  { tags: ['journey'] },
)
