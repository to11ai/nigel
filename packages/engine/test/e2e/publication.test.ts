import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { inProcess } from '../../src/runner/api.ts'
import { Admission } from '../../src/runs/admission.ts'
import type { AttemptEnd } from '../../src/runs/end.ts'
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
          const start = Effect.gen(function* () {
            const api = yield* inProcess
            const claims =
              yield* Queue.unbounded<
                Effect.Success<ReturnType<typeof api.claim>>
              >()
            const ended = yield* Queue.unbounded<AttemptEnd>()
            const { stop } = yield* runWithFakes([], {
              ...options,
              overrides: {
                claim: (input) =>
                  Effect.tap(api.claim(input), (reply) =>
                    Queue.offer(claims, reply),
                  ),
                end: (input) =>
                  Effect.tap(api.end(input), () => Queue.offer(ended, input)),
              },
            })
            const claim = awaiting(
              `${history} publication claim`,
              Queue.take(claims),
            )
            const advance = Effect.gen(function* () {
              while (true) {
                const next = yield* claim
                assert.isDefined(next)
                assert.strictEqual(next.task, id)
                const { run, attempt } = next
                const report = yield* awaiting(
                  `${history} report ${run}:${attempt}`,
                  Queue.take(ended),
                )
                assert.deepInclude(report, { run, attempt })
                const [task] = yield* app.query(
                  'select state from tasks where id = $1',
                  [id],
                )
                if (task?.state !== 'open') return yield* foldTask(app, id)
                yield* /* virtual timer: claim the successor committed by this report */ TestClock.adjust(
                  defaults.runner.claimMs,
                )
              }
            })
            return { stop, claim, advance }
          })
          const runner = yield* start
          assert.equal((yield* runner.advance).stage, 'plan_approval')
          const first = yield* readOpenGate(id, 'plan_approval')
          yield* reject(id, 'plan_approval', 'Name HTTP 410')
          yield* TestClock.adjust(defaults.runner.claimMs)
          assert.equal((yield* runner.advance).stage, 'plan_approval')
          assert.deepInclude(yield* replay(id, 'plan_approval', first.digest), {
            refused: 'digest_mismatch',
          })
          yield* approve(id, 'plan_approval')
          yield* TestClock.adjust(defaults.runner.claimMs)
          const deviations = yield* runner.advance
          assert.equal(deviations.visits.correct, 1)
          assert.equal(deviations.stage, 'deviations')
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
          const dropped = yield* Deferred.make<AttemptEnd>()
          const publisher = yield* runWithFakes([], {
            ...options,
            overrides: {
              end: (input) =>
                Effect.andThen(
                  Deferred.succeed(dropped, input),
                  Effect.interrupt,
                ),
            },
          }).pipe(Effect.provide(Admission.layer))
          const lost = yield* awaiting(
            `publisher report ${run}:1`,
            Deferred.await(dropped),
          )
          assert.deepInclude(lost, { run, attempt: 1 })
          assert(lost.outcome.state === 'succeeded')
          const publication = {
            status: 'open',
            repository: 'acme/api',
            url: `https://github.com/acme/api/pull/${merged.number}`,
            number: merged.number,
            target: merged.target,
            head: merged.head,
            base: 'a'.repeat(40),
            tree: 'e'.repeat(40),
            entry: 1,
            round: 3,
            ticket: 2,
            parent: 1,
          }
          assert.deepStrictEqual(lost.outcome.result, {
            ok: true,
            exit_code: 0,
            file: publication,
          })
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
          assert.deepStrictEqual(yield* inspect, {
            retryAfterMs: defaults.local.killDelayMs,
          })
          yield* TestClock.adjust(defaults.local.killDelayMs - 1)
          const replacement = yield* start.pipe(Effect.provide(Admission.layer))
          assert.isUndefined(yield* replacement.claim)
          assert.deepStrictEqual(yield* inspect, { retryAfterMs: 1 })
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
          yield* TestClock.adjust(defaults.runner.claimMs)
          assert.isUndefined(yield* replacement.claim)
          assert.lengthOf(keys, 1)
          assert.deepInclude((yield* foldTask(app, id)).runs[run], {
            state: 'queued',
            attempt: 1,
          })
          yield* release.pipe(Effect.provideService(RecoveryOwner, alice))
          yield* TestClock.adjust(defaults.runner.claimMs)
          const recovered = yield* replacement.advance
          assert.equal(recovered.runs[run]?.attempt, 2)
          assert.deepStrictEqual(
            sandbox.record
              .filter((box) => box.id.startsWith(`${run}-`))
              .map((box) => [box.id, box.ended]),
            [
              [`${run}-1`, true],
              [`${run}-2`, true],
            ],
          )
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
            assert.deepStrictEqual(recovered.runs[run]?.result, {
              ok: false,
              exit_code: 1,
              status: 'needs_decision',
              reason: 'Incomplete pull request history',
            })
            assert.deepInclude(recovered, {
              stage: 'pull_request',
              state: 'needs_decision',
            })
            assert.isUndefined(recovered.visits.eligibility)
            yield* replacement.stop
            assert.isTrue((yield* verifyThread(app, id)).fits)
            return
          }
          assert.equal(recovered.stage, 'merged')
          assert.deepStrictEqual(recovered.results.pull_request, {
            ...publication,
            ok: true,
            exit_code: 0,
          })
          yield* signal(id, 'merged', merged)
          yield* TestClock.adjust(defaults.runner.claimMs)
          const end = yield* replacement.advance
          yield* replacement.stop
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
