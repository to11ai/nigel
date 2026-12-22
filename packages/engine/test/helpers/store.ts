import { Cause, Effect, Exit, type Layer, type Scope } from 'effect'
import { AskablePeople } from '../../src/engine/people.ts'
import { type BlobStore, Blobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import type { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from './blobs.ts'
import { testTransactionClock } from './clock.ts'
import {
  TestDatabase,
  type TestDatabaseService,
  testDatabase,
} from './database.ts'

/** The actor of the tests: the one local user. */
export const alice: Actor = { kind: 'user', id: 'alice', name: 'alice' }

/** The people whom a question can name in a test: `alice` and `bob`. */
export const testPeople = AskablePeople.layer(['alice', 'bob'])

/** The ids of the examples in docs/design/implementation.md#identifiers. */
export const ids = {
  project: 'prj_01m8xj3jm0ebsacsd61g9d528r',
} as const

// The time of the rows made by hand: the start of the test clock.
const start = new Date(0)

/**
 * Inserts a project by hand, with a snapshot of version 1 that holds no
 * files, and makes that snapshot active.
 */
export const insertProject = (
  on: Statements,
  project: { readonly id?: string; readonly name?: string } = {},
) =>
  Effect.gen(function* () {
    const id = project.id ?? ids.project
    yield* on.query('insert into projects (id, name) values ($1, $2)', [
      id,
      project.name ?? 'api',
    ])
    yield* on.query(
      `insert into definitions
         (project, version, files, engine_version, schema_version, defaults,
          digest, applied_at, applied_by)
       values ($1, 1, '{}', '0.1.0', 'v1', '{}', $2, $3, $4)`,
      [id, '0'.repeat(64), start, JSON.stringify(alice)],
    )
    yield* on.query('update projects set active_version = 1 where id = $1', [
      id,
    ])
    return id
  })

/**
 * Runs `test` on a fresh database without a project. The store works with
 * the role of the control plane and, unless `clock` says otherwise, the time
 * of the test, and a question can name `testPeople`. `test` gets both
 * connections, and changes by hand go through `owner`.
 */
export const withStore = <A, E>(
  test: (
    database: TestDatabaseService,
  ) => Effect.Effect<
    A,
    E,
    | Database
    | BlobStore
    | TestDatabase
    | TransactionClock
    | AskablePeople
    | Admission
    | Scope.Scope
  >,
  clock: Layer.Layer<TransactionClock> = testTransactionClock,
) =>
  Effect.gen(function* () {
    const database = yield* testDatabase
    return yield* test(database).pipe(
      Effect.provideService(TestDatabase, database),
      Effect.provideService(Database, database.app),
      Effect.provideService(Blobs, memoryBlobs()),
      Effect.provide([clock, testPeople, Admission.layer]),
    )
  })

/** The runner of the attempts that a test starts by hand. */
export const testRunner: Actor = { kind: 'runner', id: 'runner-1' }

/**
 * Starts an attempt of a run in a change of its own: it writes the row of
 * the run as a claim does, so that the row and the fold of the thread agree,
 * and appends `run.started`. It gives the event.
 */
export const startAttempt = (
  task: string,
  run: string,
  attempt: number,
  actor: Actor = testRunner,
  omittedFiles?: ReadonlyArray<string>,
) =>
  withTask(task, ({ tx, append }) =>
    Effect.andThen(
      tx.query(
        `update runs set state = 'running', holder = $2, usage = $3
          where id = $1`,
        [run, testRunner.id, JSON.stringify({ tokens: [] })],
      ),
      append({
        type: 'run.started',
        payload: {
          runner: testRunner.id,
          ...(omittedFiles === undefined ? {} : { handoff: [], omittedFiles }),
        },
        actor,
        run,
        attempt,
      }),
    ),
  )

/** Appends a comment of `alice` to the task, in a change of its own. */
export const comment = (task: string, text: string) =>
  withTask(task, ({ append }) =>
    append({ type: 'comment.added', payload: { text }, actor: alice }),
  )

/** Give the comments marked 'future' version 2 until the teardown fold. */
export const futureComments = (owner: Statements, task: string) => {
  const set = (v: number) =>
    owner.query(
      `update events set v = $2 where task = $1 and type = 'comment.added' and payload->>'text' = 'future'`,
      [task, v],
    )
  return Effect.acquireRelease(set(2), () => set(1).pipe(Effect.orDie))
}

/** The message of the defect that an effect died with. */
export const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit) || !Cause.hasDies(exit.cause)) {
      return 'the effect did not die'
    }
    return String((Cause.squash(exit.cause) as Error).message)
  })
