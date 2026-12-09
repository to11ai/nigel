import { Cause, Effect, Exit, type Layer } from 'effect'
import { Database, type Statements } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import type { TransactionClock } from '../../src/store/transaction-clock.ts'
import { withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from './clock.ts'
import { type TestDatabaseService, testDatabase } from './database.ts'
import { byHand } from './fold.ts'

/** The actor of the tests: the one local user. */
export const alice: Actor = { kind: 'user', id: 'alice', name: 'alice' }

/** The ids of the examples in docs/design/implementation.md#identifiers. */
export const ids = {
  project: 'prj_01m8xj3jm0ebsacsd61g9d528r',
  task: 'tsk_01m904g9m0fparxt416r4hcvvb',
  run: 'run_01m904j938e4ysf3bc1z9s07zj',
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
 * Inserts a task row by hand, in a project that `insertProject` made. It
 * stands in for creating a task, which comes with the process engine.
 */
export const insertTask = (
  on: Statements,
  task: {
    readonly id?: string
    readonly project?: string
    readonly number?: number
    readonly title?: string
  } = {},
) =>
  Effect.gen(function* () {
    const id = task.id ?? ids.task
    yield* on.query(
      `insert into tasks
         (id, project, number, definition_version, title, inputs, state,
          created_at, updated_at)
       values ($1, $2, $3, 1, $4, $5, 'open', $6, $6)`,
      [
        id,
        task.project ?? ids.project,
        task.number ?? 1,
        task.title ?? 'Add a health check',
        JSON.stringify({ body: '', trust: 'person' }),
        start,
      ],
    )
    yield* byHand(on, id, 'insertTask makes the row of the task by hand')
    return id
  })

/**
 * Inserts a run of a stage by hand, in a task that `insertTask` made. It
 * stands in for queuing a run, which comes with the runs.
 */
export const insertRun = (
  on: Statements,
  run: {
    readonly id?: string
    readonly task?: string
    readonly stage?: string
  } = {},
) =>
  Effect.gen(function* () {
    const id = run.id ?? ids.run
    yield* on.query('insert into runs (id, task, stage) values ($1, $2, $3)', [
      id,
      run.task ?? ids.task,
      run.stage ?? 'planning',
    ])
    yield* byHand(
      on,
      run.task ?? ids.task,
      'insertRun makes the row of a run by hand',
    )
    return id
  })

/** A project and one task in it, both made by hand. */
export const insertProjectAndTask = (on: Statements) =>
  Effect.andThen(insertProject(on), insertTask(on))

/**
 * Runs `test` on a fresh database that holds the project and the task of
 * `insertProjectAndTask`. The store works with the role of the control plane
 * and, unless `clock` says otherwise, the time of the test. `test` gets both
 * connections, and changes by hand go through `owner`.
 */
export const withStore = <A, E>(
  test: (
    database: TestDatabaseService,
  ) => Effect.Effect<A, E, Database | TransactionClock>,
  clock: Layer.Layer<TransactionClock> = testTransactionClock,
) =>
  Effect.gen(function* () {
    const database = yield* testDatabase
    yield* insertProjectAndTask(database.owner)
    return yield* test(database).pipe(
      Effect.provideService(Database, database.app),
      Effect.provide(clock),
    )
  })

/** Appends a comment of `alice` to the task, in a change of its own. */
export const comment = (text: string, task: string = ids.task) =>
  withTask(task, ({ append }) =>
    append({ type: 'comment.added', payload: { text }, actor: alice }),
  )

/** The message of the defect that an effect died with. */
export const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit) || !Cause.hasDies(exit.cause)) {
      return 'the effect did not die'
    }
    return String((Cause.squash(exit.cause) as Error).message)
  })
