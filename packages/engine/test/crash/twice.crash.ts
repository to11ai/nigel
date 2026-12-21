import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { fileActions, runAction } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { startControl } from '../../src/local/control.ts'
import { memoryTranscripts, Transcripts } from '../../src/runner/transcripts.ts'
import { checkLeases, runnerGone } from '../../src/runs/leases.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { applyRetention } from '../../src/store/retention.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { unwantedTranscripts } from '../../src/store/transcripts.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  createProjectAndTask,
  eventsOf,
  newTask,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { claimed, passing } from '../helpers/runner.ts'
import { applyFixture } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { taskLock } from './monitor.ts'

const solo = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

it.effect('unblock delivers the same dependency once', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(solo)
      const needed = yield* createTask(newTask(project))
      const { id } = yield* createTask(newTask(project, { needs: [needed.id] }))
      yield* succeed(needed.id, {})
      const act = runAction({ task: id, kind: 'unblock', key: needed.id })
      assert.isTrue(yield* act)
      assert.isFalse(yield* act)
      assert.deepStrictEqual(
        (yield* typesOf(id)).filter(
          (type) => type !== 'task.created' && type !== 'task.blocked',
        ),
        ['task.unblocked', 'stage.entered', 'run.queued'],
      )
    }),
  ),
)

it.effect('a repeated gate timer expires its opening once', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyFixture()
      const { id } = yield* createTask(newTask(project))
      yield* succeed(id, { plan: 'Document expiry.' })
      yield* TestClock.adjust('72 hours')
      const act = runAction({
        task: id,
        kind: 'expire',
        key: 'plan_approval:1',
      })
      assert.isTrue(yield* act)
      assert.isFalse(yield* act)
      assert.deepStrictEqual(
        (yield* typesOf(id)).filter(
          (type) => type === 'gate.expired' || type === 'task.needs_decision',
        ),
        ['gate.expired', 'task.needs_decision'],
      )
    }),
  ),
)

// Return the same candidate twice, as if two workers read it before either
// took the task lock. Never duplicate the reads under that lock.
function duplicate(app: Database['Service'], selection: RegExp) {
  let locks = 0
  const wrap = (on: Statements): Statements => ({
    query: (sql, args) =>
      Effect.map(on.query(sql, args), (rows) => {
        if (taskLock.test(sql)) locks++
        if (!selection.test(sql) || !rows.length) return rows
        assert.lengthOf(rows, 1)
        return [...rows, ...rows]
      }),
  })
  return {
    db: Database.of({
      ...wrap(app),
      transaction: (body) => app.transaction((tx) => body(wrap(tx))),
    }),
    taskLockCount: () => locks,
  }
}

for (const reason of ['deadline', 'runner_gone']) {
  it.effect(`a repeated ${reason} ends the same attempt once`, () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run } = yield* claimed
        if (reason === 'deadline') {
          yield* passing(defaults.lease.leaseMs - defaults.lease.checkMs)
          yield* TestClock.adjust(defaults.lease.checkMs)
        }
        const { db, taskLockCount } = duplicate(
          app,
          /select id, task, attempt from runs/,
        )
        yield* (
          reason === 'deadline' ? checkLeases() : runnerGone('runner-1')
        ).pipe(Effect.provideService(Database, db))
        assert.equal(taskLockCount(), 2)
        assert.deepStrictEqual(
          yield* app.query('select state,lost_attempts from runs where id=$1', [
            run,
          ]),
          [{ state: 'queued', lost_attempts: 1 }],
        )
        const lost = (yield* eventsOf(task)).filter(
          (e) => e.type === 'run.lease_expired',
        )
        assert.lengthOf(lost, 1)
        assert.deepInclude(lost[0]?.payload, { reason })
      }),
    ),
  )
}

it.effect('repeat retention and deletion of the same unwanted transcript', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(solo)
      const { id } = yield* createTask(newTask(project))
      yield* succeed(id, {})
      yield* TestClock.adjust('91 days')
      const retention = duplicate(app, /select id from tasks\s+where project/)
      assert.equal(
        yield* applyRetention().pipe(
          Effect.provideService(Database, retention.db),
        ),
        1,
      )
      assert.equal(retention.taskLockCount(), 2)
      assert.lengthOf(
        (yield* typesOf(id)).filter((t) => t === 'retention.applied'),
        1,
      )
      const [row] = yield* unwantedTranscripts()
      if (!row) return assert.fail('Missing unwanted transcript')
      const store = memoryTranscripts()
      yield* store.put(row, Stream.succeed(Uint8Array.of(1)))
      const deletion = duplicate(app, /from transcripts t join runs/)
      const ready = yield* Deferred.make<void>()
      const swept = yield* Deferred.make<void>()
      let deletes = 0
      yield* startControl(ready, assert.fail).pipe(
        Effect.provideService(Database, deletion.db),
        Effect.provideService(Transcripts, {
          ...store,
          delete: (attempt) =>
            Effect.tap(store.delete(attempt), () =>
              Effect.sync(() => {
                deletes++
              }),
            ),
          list: () =>
            Effect.tap(store.list(), () => Deferred.succeed(swept, undefined)),
        }),
      )
      yield* Deferred.succeed(ready, undefined)
      yield* Deferred.await(swept)
      assert.equal(deletion.taskLockCount(), 2)
      assert.equal(deletes, 2)
      assert.isUndefined(store.read(row))
      assert.deepStrictEqual(
        yield* app.query('select state from transcripts'),
        [{ state: 'deleted' }],
      )
      assert.isTrue((yield* verifyThread(app, id)).fits)
    }),
  ),
)

it.effect('file deletion repeats after losing the acknowledgement', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const attempt = yield* claimed
      const blobs = memoryBlobs()
      const digest = yield* blobs.put(task, Stream.succeed(Uint8Array.of(1)))
      yield* callTool({
        ...attempt,
        id: 'attach',
        tool: 'add_artifact',
        arguments: { path: 'a' },
        file: { digest, size: 1 },
      })
      const file = (yield* readThread(app, task)).find(
        (e) => e.type === 'artifact.added',
      )
      if (!file) return assert.fail('Missing artifact')
      yield* removePayload(task, file.cursor, 'Private.', alice)
      const { deleteFileStep } = yield* fileActions
      const first = yield* Effect.exit(
        deleteFileStep((id, key) =>
          Effect.andThen(blobs.delete(id, key), Effect.interrupt),
        ),
      )
      assert.isTrue(Exit.hasInterrupts(first))
      assert.isUndefined(yield* blobs.read(task, digest))
      assert.isTrue(yield* deleteFileStep(blobs.delete))
      assert.isEmpty(yield* app.query('select task from background'))
    }),
  ),
)
