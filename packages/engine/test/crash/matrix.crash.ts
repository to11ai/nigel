import { assert, it } from '@effect/vitest'
import { Cause, Deferred, Effect, Exit, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { inProcess } from '../../src/runner/api.ts'
import { memoryTranscripts } from '../../src/runner/transcripts.ts'
import { Admission } from '../../src/runs/admission.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { inspectExecution } from '../../src/runs/recovery.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { acceptanceFakes } from '../helpers/acceptance.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { destination } from '../helpers/destination.ts'
import { approve, newTask, signal } from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { guarded, monitor } from './monitor.ts'

const files: Record<string, string> = {
  standards_review: 'standards.json',
  requirements_review: 'requirements.json',
  answer: 'answers.json',
}

function journey(points: string[], dropAfter?: number) {
  return Effect.scoped(
    withStore(({ app }) =>
      Effect.gen(function* () {
        const fakes = yield* acceptanceFakes()
        // The runner can flush output after submission, before reporting files.
        const harness = yield* fakeHarnessAdapter({
          name: 'claude-code',
          script(turn, message, session) {
            const steps = fakes.script(turn, message, session)
            if (session.env.NIGEL_STAGE === 'standards_review')
              steps.push({ type: 'say', text: 'Review complete.' })
            return steps
          },
        })
        const remote = yield* destination(fakes)
        const blobs = memoryBlobs()
        const transcripts = memoryTranscripts()
        let rechecked: string | undefined
        const start = Effect.gen(function* () {
          const db = yield* Database
          const [kept] = yield* db.query(
            'select id, attempt, stage, result from runs where holder is not null and result is not null',
          )
          const missing = kept && files[String(kept.stage)]
          yield* runnerGone('runner-1')
          // Closing the scope has terminated all in-process fakes.
          for (const {
            run,
            attempt,
            terminationPending,
          } of yield* outstandingExecutions) {
            if (terminationPending)
              yield* inspectExecution({
                run,
                attempt,
                evidence: 'verified_stop',
              })
          }
          const [project] = yield* db.query('select id from projects')
          const projectId = project
            ? String(project.id)
            : (yield* applyFiles(fakes.files)).project
          const [task] = yield* db.query('select id from tasks')
          const id = task
            ? String(task.id)
            : (yield* createTask(newTask(projectId, fakes.task))).id
          const api = yield* inProcess
          const ended = yield* Queue.unbounded<void>()
          let started = false
          for (;;) {
            const [row] = yield* db.query(
              'select state from tasks where id = $1',
              [id],
            )
            if (missing && !rechecked)
              assert.equal(row?.state, 'needs_decision')
            if (row?.state !== 'open') {
              const state = yield* foldTask(db, id)
              if (state.state === 'finished') {
                assert.deepInclude(state.rounds, { planning: 2 })
                assert.deepInclude(state.visits, {
                  implement: 2,
                  check: rechecked ? 3 : 2,
                  build: rechecked ? 2 : 1,
                })
                assert.deepInclude(state.results.outcome, {
                  verdict: 'met',
                  landed: fakes.merged.landed,
                })
                assert.isTrue((yield* verifyThread(db, id)).fits)
                return
              }
              if (
                state.state === 'needs_decision' &&
                state.reason === 'file_fault'
              ) {
                assert.isUndefined(rechecked)
                const stage = String(state.stage)
                assert.isDefined(kept)
                assert.equal(stage, kept.stage)
                assert.isString(missing)
                const events = yield* readThread(db, id)
                const submitted = events.findLast(
                  (e) => e.type === 'result.submitted',
                )
                assert.isDefined(submitted)
                assert.strictEqual(submitted.run, kept.id)
                assert.strictEqual(submitted.attempt, kept.attempt)
                assert.deepStrictEqual(submitted.payload, {
                  stage,
                  result: kept.result,
                })
                const decision = events.findLast(
                  (e) => e.type === 'task.needs_decision',
                )
                assert.deepStrictEqual(decision?.payload, {
                  reason: 'file_fault',
                  stage,
                  files: [{ fault: 'unreported', paths: [missing] }],
                })
                assert.isEmpty(remote.writes)
                fakes.recheck(state.visits, stage)
                rechecked = stage
                yield* moveTask({
                  task: id,
                  stage: 'check',
                  actor: alice,
                  writer: 'person',
                  comment:
                    'Recheck the same revision and regenerate the missing review file.',
                })
                continue
              }
              assert.equal(
                state.state,
                'waiting',
                `${state.stage}: ${state.reason}`,
              )
              if (state.stage === 'merged')
                yield* signal(id, 'merged', fakes.merged)
              else {
                assert.include(['plan_approval', 'deviations'], state.stage)
                yield* approve(id, String(state.stage))
              }
              continue
            }
            // Why advance only between attempts: a heartbeat racing an end
            // would change which commit a reproduction number names.
            if (!started) {
              yield* runWithFakes([], {
                blobs,
                transcripts,
                places: 1,
                secrets: fakes.secrets,
                adapter: () => guarded(harness),
                provider: () => guarded(remote.sandbox),
                overrides: {
                  end: (input) =>
                    Effect.tap(api.end(input), () =>
                      Queue.offer(ended, undefined),
                    ),
                },
              })
              started = true
            } else {
              yield* /* virtual timer: claim the next queued attempt after its predecessor reported */ TestClock.adjust(
                defaults.runner.claimMs,
              )
            }
            yield* Queue.take(ended)
          }
        }).pipe(Effect.provide(Admission.layer), Effect.scoped)
        const first = yield* monitor(app, dropAfter)
        const exit = yield* Effect.exit(
          Effect.raceFirst(
            start.pipe(Effect.provideService(Database, first.db)),
            Deferred.await(first.dropped),
          ),
        )
        points.push(...first.points)
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
          return yield* Effect.failCause(exit.cause)
        if (dropAfter !== undefined) {
          assert.isTrue(Deferred.isDoneUnsafe(first.dropped))
          const restarted = yield* monitor(app)
          yield* start.pipe(Effect.provideService(Database, restarted.db))
        } else yield* exit
        assert.deepStrictEqual(remote.writes, ['create'])
        assert.lengthOf(remote.pulls, 1)
        assert.deepInclude(remote.pulls[0], {
          head: fakes.merged.head,
          number: fakes.merged.number,
        })
        const reviews = harness.record.filter(
          ({ env }) => env.NIGEL_STAGE === 'requirements_review',
        )
        assert.equal(reviews.at(-1)?.env.HEAD_COMMIT, fakes.merged.head)
        for (const { env } of reviews)
          assert.equal(
            env.HANDOFF,
            String(env.HEAD_COMMIT === fakes.merged.head),
          )
        assert.deepStrictEqual(fakes.problems(), [])
        if (rechecked)
          console.info(
            `Recovered ${rechecked} file_fault at commit ${dropAfter} (${points.at(-1)})`,
          )
      }),
    ),
  )
}

declare module 'vitest' {
  interface TaskMeta {
    matrix?: { drops: number; firstFailedDrop: number | null }
  }
}

it.effect(
  'restart after every writing commit of the issue journey',
  ({ task }) =>
    Effect.gen(function* () {
      const baseline: string[] = []
      yield* awaiting('crash control', journey(baseline))
      assert.isAbove(baseline.length, 20)
      assert.lengthOf(
        baseline.filter(
          (point, i) =>
            point === 'agent.message' && baseline[i - 1] === 'result.submitted',
        ),
        2,
      )
      const only = process.env.NIGEL_CRASH_POINT
      const cases =
        only === undefined ? baseline.map((_, i) => i + 1) : [Number(only)]
      const failures: string[] = []
      let firstFailedDrop: number | null = null
      for (const n of cases) {
        assert.isTrue(Number.isSafeInteger(n) && n > 0 && n <= baseline.length)
        const points: string[] = []
        const result = yield* Effect.exit(
          awaiting(`crash point ${n}`, journey(points, n)),
        )
        const label = `commit ${n} (${baseline[n - 1]})`
        if (Exit.isFailure(result))
          failures.push(`${label}: ${Cause.pretty(result.cause)}`)
        else if (points.some((point, i) => point !== baseline[i]))
          failures.push(`${label}: different commit sequence`)
        if (failures.length) firstFailedDrop ??= n
      }
      if (only === undefined)
        task.meta.matrix = { drops: cases.length, firstFailedDrop }
      console.info(`Exercised ${cases.length} of ${baseline.length} commits`)
      assert.deepStrictEqual(failures, [])
    }),
  { tags: ['crash-matrix'] },
)
