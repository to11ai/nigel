import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { inProcess } from '../../src/runner/api.ts'
import { Admission } from '../../src/runs/admission.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import {
  acceptExecutionRisk,
  executionRecovery,
  inspectExecution,
  RecoveryOwner,
} from '../../src/runs/recovery.ts'
import { defaults } from '../../src/store/defaults.ts'
import { verifyThread } from '../../src/store/thread.ts'
import { acceptanceFakes, merged } from '../helpers/acceptance.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { destination } from '../helpers/destination.ts'
import {
  approve,
  newTask,
  queuedRun,
  readOpenGate,
  reject,
  signal,
} from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { journeyReports, nextClaim } from './reports.ts'

function replay(task: string, gate: string, digest: string) {
  return decideGate({
    task,
    gate,
    decision: 'approved',
    digest,
    writer: 'person',
    actor: alice,
    board: 'api',
    shown: 'client',
  })
}

for (const history of ['complete', 'unknown'] as const) {
  it.effect(
    `restart after queue and lost publication report with ${history} history`,
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const fakes = yield* acceptanceFakes('revision')
          const { project } = yield* applyFiles(fakes.files)
          const { id } = yield* createTask(newTask(project, fakes.task))
          const { sandbox, pulls, writes, keys, reads, resetDestinationReads } =
            yield* destination(fakes)
          const options = {
            blobs: memoryBlobs(),
            provider: () => sandbox,
            adapter: () => fakes.harness,
            secrets: fakes.secrets,
          }
          const reports = yield* journeyReports(id)
          const runner = yield* runWithFakes([], {
            ...options,
            overrides: { end: reports.end },
          })
          assert.equal(
            (yield* reports.through('initialPlanApproval')).stage,
            'plan_approval',
          )
          const first = yield* readOpenGate(id, 'plan_approval')
          yield* reject(id, 'plan_approval', 'Name HTTP 410')
          yield* nextClaim
          assert.equal(
            (yield* reports.through('revisedPlanApproval')).stage,
            'plan_approval',
          )
          assert.deepInclude(yield* replay(id, 'plan_approval', first.digest), {
            refused: 'digest_mismatch',
          })
          yield* approve(id, 'plan_approval')
          yield* nextClaim
          const built = yield* reports.through('deviationsPause')
          assert.equal(built.visits.correct, 1)
          assert.equal(built.stage, 'deviations')
          yield* runner.stop
          const gate = yield* readOpenGate(id, 'deviations')
          assert.deepInclude((gate.subject as { result: object }).result, {
            head: merged.head,
            round: 3,
          })
          yield* approve(id, 'deviations')
          const run = yield* queuedRun(id)
          assert.deepInclude((yield* foldTask(app, id)).runs[run], {
            stage: 'pull_request',
            state: 'queued',
          })
          assert.isEmpty(writes)
          // Lose the runner after the command returns, before its report reaches Postgres.
          const dropped = yield* Deferred.make<{
            run: string
            attempt: number
          }>()
          const publisher = yield* runWithFakes([], {
            ...options,
            overrides: {
              end: ({ run, attempt }) =>
                Effect.andThen(
                  Deferred.succeed(dropped, { run, attempt }),
                  Effect.interrupt,
                ),
            },
          }).pipe(Effect.provide(Admission.layer))
          assert.deepStrictEqual(
            yield* awaiting('droppedPublisherEnd', Deferred.await(dropped)),
            { run, attempt: 1 },
          )
          yield* publisher.stop
          resetDestinationReads(history)
          assert.deepStrictEqual(writes, ['create'])
          assert.isUndefined((yield* foldTask(app, id)).results.pull_request)
          yield* runnerGone('runner-1')
          assert.deepInclude((yield* foldTask(app, id)).runs[run], {
            state: 'queued',
            attempt: 1,
          })
          const inspect = inspectExecution({
            run,
            attempt: 1,
            evidence: 'unknown',
          })
          const delay = defaults.local.killDelayMs
          assert.deepStrictEqual(yield* inspect, { retryAfterMs: delay })
          yield* TestClock.adjust(delay - 1)
          assert.deepStrictEqual(yield* inspect, { retryAfterMs: 1 })
          const claims = yield* Queue.unbounded<boolean>()
          const recovery = yield* Effect.gen(function* () {
            const api = yield* inProcess
            const reports = yield* journeyReports(id)
            yield* runWithFakes([], {
              ...options,
              overrides: {
                end: reports.end,
                claim: (input) =>
                  Effect.tap(api.claim(input), (reply) =>
                    Queue.offer(claims, !!reply),
                  ),
              },
            })
            return reports
          }).pipe(Effect.provide(Admission.layer))
          assert.isFalse(
            yield* awaiting('claim during inspection', Queue.take(claims)),
          )
          yield* TestClock.adjust(1)
          const { cursor } = yield* inspect
          if (!cursor) return assert.fail('Expected an execution hold')
          const [held] = (yield* executionRecovery({ task: id })).executions
          assert.deepInclude(held, {
            run,
            attempt: 1,
            terminationPending: true,
          })
          assert.equal(held?.inspection?.outcome, 'needs_person')
          const release = acceptExecutionRisk({
            run,
            attempt: 1,
            cursor,
            note: 'Checked the worker and accepted the remaining risk.',
          })
          assert.deepInclude(yield* Effect.flip(release), {
            _tag: 'TaskRefusedError',
            input: 'actor',
          })
          assert.deepInclude(yield* replay(id, 'deviations', gate.digest), {
            refused: 'not_open',
          })
          yield* nextClaim
          assert.isFalse(
            yield* awaiting('claim during hold', Queue.take(claims)),
          )
          assert.lengthOf(keys, 1)
          assert.deepInclude((yield* foldTask(app, id)).runs[run], {
            state: 'queued',
            attempt: 1,
          })
          yield* release.pipe(Effect.provideService(RecoveryOwner, alice))
          yield* nextClaim
          const recovered = yield* recovery.through('recoveryAfterRelease')
          assert.equal(recovered.runs[run]?.attempt, 2)
          assert.include(reads, history)
          assert.isString(keys[0])
          assert.deepStrictEqual(keys, [keys[0], keys[0]])
          assert.deepStrictEqual(writes, ['create'])
          assert.lengthOf(pulls, 1)
          assert.deepInclude(pulls[0], {
            branch: `task/${id}`,
            head: merged.head,
            number: merged.number,
          })
          if (history === 'unknown') {
            assert.deepInclude(recovered, {
              stage: 'pull_request',
              state: 'needs_decision',
            })
            assert.isUndefined(recovered.visits.eligibility)
            assert.isTrue((yield* verifyThread(app, id)).fits)
            return
          }
          assert.equal(recovered.stage, 'merged')
          assert.deepInclude(recovered.results.pull_request, {
            number: merged.number,
            head: merged.head,
          })
          yield* signal(id, 'merged', merged)
          yield* nextClaim
          const end = yield* recovery.through('terminalAfterMerge')
          assert.equal(end.state, 'finished')
          assert.deepInclude(end.results.outcome, {
            verdict: 'met',
            landed: merged.landed,
          })
          assert.isTrue((yield* verifyThread(app, id)).fits)
        }),
      ),
    { tags: ['journey'] },
  )
}
