import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { type FoldedTask, foldTask } from '../../src/engine/fold.ts'
import { Admission } from '../../src/runs/admission.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import {
  acceptExecutionRisk,
  executionRecovery,
  inspectExecution,
  RecoveryOwner,
} from '../../src/runs/recovery.ts'
import { TaskState } from '../../src/store/task.ts'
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
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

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

const stages = new Set([
  'triage',
  'planning',
  'plan',
  'plan_review',
  'plan_identity',
  'plan_approval',
  'approved_plan',
  'build',
  'implement',
  'check',
  'measure',
  'no_plan',
  'evaluate',
  'reviews',
  'answer',
  'confirm_follow_ups',
  'approved_follow_ups',
  'prepare_standards',
  'standards_review',
  'prepare_requirements',
  'requirements_review',
  'prepare_integrity',
  'integrity_review',
  'prepare_security',
  'security',
  'check_security',
  'prepare_ci_security',
  'ci_security_review',
  'prepare_comment',
  'comment_review',
  'prepare_adversarial',
  'adversarial_review',
  'prepare_ux',
  'ux_review',
  'review_verdict',
  'correct',
  'conformance',
  'deviations',
  'confirm_without_plan',
  'pull_request',
  'eligibility',
  'merged',
  'verify_merge',
  'outcome',
])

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
          const runner = yield* runWithFakes([], options)
          function wait(
            checkpoint:
              | 'initialPlanApproval'
              | 'revisedPlanApproval'
              | 'firstCorrection'
              | 'deviationsPause'
              | 'droppedPublisherEnd'
              | 'recoveryAfterRelease'
              | 'terminalAfterMerge',
            reached: (task: FoldedTask) => boolean,
          ) {
            let observations = 0
            let last: FoldedTask | undefined
            return untilTask(id, (task) => {
              observations++
              last = task
              return reached(task)
            }).pipe(
              Effect.tapDefect(() =>
                Effect.sync(() => {
                  if (observations !== 200 || !last) return
                  const { state, stage } = last
                  console.error(
                    'publication wait',
                    JSON.stringify({
                      history,
                      checkpoint,
                      observations,
                      state: TaskState.literals.includes(state)
                        ? state
                        : 'unknown',
                      stage: stage && stages.has(stage) ? stage : 'unknown',
                    }),
                  )
                }),
              ),
            )
          }
          const paused = (t: FoldedTask) =>
            t.state === 'waiting' || t.state === 'needs_decision'
          assert.equal(
            (yield* wait('initialPlanApproval', paused)).stage,
            'plan_approval',
          )
          const first = yield* readOpenGate(id, 'plan_approval')
          yield* reject(id, 'plan_approval', 'Name HTTP 410')
          assert.equal(
            (yield* wait('revisedPlanApproval', paused)).stage,
            'plan_approval',
          )
          assert.deepInclude(yield* replay(id, 'plan_approval', first.digest), {
            refused: 'digest_mismatch',
          })
          yield* approve(id, 'plan_approval')
          yield* wait('firstCorrection', (t) => t.visits.correct === 1)
          assert.equal(
            (yield* wait('deviationsPause', paused)).stage,
            'deviations',
          )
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
          let dropped: string | undefined
          const publisher = yield* runWithFakes([], {
            ...options,
            overrides: {
              end: (input) => {
                dropped = input.run
                return Effect.interrupt
              },
            },
          }).pipe(Effect.provide(Admission.layer))
          yield* wait('droppedPublisherEnd', () => dropped !== undefined)
          assert.equal(dropped, run)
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
          yield* inspect
          yield* runWithFakes([], options).pipe(Effect.provide(Admission.layer))
          yield* TestClock.adjust(5000)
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
          yield* TestClock.adjust(5000)
          assert.lengthOf(keys, 1)
          assert.deepInclude((yield* foldTask(app, id)).runs[run], {
            state: 'queued',
            attempt: 1,
          })
          yield* release.pipe(Effect.provideService(RecoveryOwner, alice))
          const recovered = yield* wait('recoveryAfterRelease', paused)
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
          const end = yield* wait(
            'terminalAfterMerge',
            (t) => t.state === 'finished' || t.state === 'needs_decision',
          )
          assert.equal(end.state, 'finished')
          assert.deepInclude(end.results.outcome, {
            verdict: 'met',
            landed: merged.landed,
          })
          assert.isTrue((yield* verifyThread(app, id)).fits)
        }),
      ),
    30_000,
  )
}
