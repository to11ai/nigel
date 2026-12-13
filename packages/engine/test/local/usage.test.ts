import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { foldEvents, inspectUsage } from '../../src/engine/fold.ts'
import { skipQuestion } from '../../src/engine/questions.ts'
import { startPostgres } from '../../src/local/postgres.ts'
import { Admission } from '../../src/runs/admission.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { pauseAttempt } from '../../src/runs/pause.ts'
import { Database } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { readThread } from '../../src/store/thread.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { call, claimed, report, submit } from '../helpers/runner.ts'
import { alice, testPeople } from '../helpers/store.ts'

it.effect(
  'inspection after a local restart agrees with replay across a pause and a new claim',
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-use-'))),
        (dir) =>
          Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      const start = Effect.acquireRelease(
        Effect.promise(() => startPostgres(dir)),
        (pg) => Effect.promise(() => pg.stop()),
      )
      const task = yield* Effect.scoped(
        Effect.gen(function* () {
          const pg = yield* start
          const owner = yield* Database.connect(pg.ownerUrl)
          yield* migrate(yield* readMigrations).pipe(
            Effect.provideService(Database, owner),
          )
          const db = yield* Database.connect(pg.appUrl)
          return yield* Effect.gen(function* () {
            const { project } = yield* applyProcess(chain)
            const { id: task } = yield* createTask(newTask(project))
            const first = yield* claimed
            yield* appendEvents({
              run: first.run,
              attempt: first.attempt,
              key: 'one',
              events: [
                {
                  type: 'usage',
                  payload: {
                    tokens: [{ model: 'opus', kind: 'input', count: 7 }],
                  },
                },
              ],
            })
            yield* call(first, 'ask', { questions: [{ text: 'Which port?' }] })
            yield* pauseAttempt({
              ...first,
              activeMs: 210,
              reason: 'warm_period',
            })
            yield* skipQuestion({
              task,
              question: 1,
              writer: 'person',
              actor: alice,
            })
            const next = yield* claimed
            yield* submit(next, { plan: 'Use port 8080.' })
            yield* report(next, { state: 'succeeded' }, 430)
            return task
          }).pipe(
            Effect.provideService(Database, db),
            Effect.provide([testTransactionClock, testPeople, Admission.layer]),
          )
        }),
      )
      const pg = yield* start
      const db = yield* Database.connect(pg.appUrl)
      const inspected = yield* inspectUsage({ task }).pipe(
        Effect.provideService(Database, db),
      )
      assert.deepStrictEqual(inspected, {
        activeMs: 640,
        tokens: [{ model: 'opus', kind: 'input', count: 7 }],
        usd: null,
        attempts: [
          {
            outcome: 'paused',
            activeMs: 210,
            coverage: 'complete',
            source: 'harness',
          },
          {
            outcome: 'succeeded',
            activeMs: 430,
            coverage: 'unknown',
            source: null,
          },
        ],
      })
      assert.deepStrictEqual(
        inspected,
        foldEvents(yield* readThread(db, task)).history,
      )
    }),
  20000,
)
