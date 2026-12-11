// The raw transcripts that a removal or retention gave up. Their objects lie
// outside the database, and the control loop deletes them after the change
// that gave them up (see The row of a raw transcript in
// docs/design/tasks-and-process.md#tasks-and-the-thread). None of these
// functions is called by the store itself.

import { Effect, Schema } from 'effect'
import { holdsZero } from '../definition/words.ts'
import { Database, type DatabaseError, type NoAnswerError } from './database.ts'
import { Name, storeInput } from './input.ts'
import { withTask } from './with-task.ts'

/** The attempt of a raw transcript. */
export interface TranscriptAttempt {
  readonly run: string
  readonly attempt: number
}

/** A raw transcript that is not wanted. */
export interface UnwantedTranscript extends TranscriptAttempt {
  /** The runner that holds the attempt, or null when no runner holds it. */
  readonly runner: string | null
}

/**
 * The raw transcripts whose row is unwanted, in the order of the runs and
 * the attempts, each with the runner that holds its attempt. Only the newest
 * attempt of a run can be held, and its runner holds it until the attempt is
 * known to be over.
 */
export const unwantedTranscripts = Effect.fnUntraced(function* () {
  const rows = yield* (yield* Database).query(
    `select t.run, t.attempt,
            case when r.attempt = t.attempt then r.holder end as runner
       from transcripts t join runs r on r.id = t.run
      where t.state = 'unwanted'
      order by t.run, t.attempt`,
  )
  return rows.map(
    (row): UnwantedTranscript => ({
      run: String(row.run),
      attempt: Number(row.attempt),
      runner: row.runner === null ? null : String(row.runner),
    }),
  )
})

/**
 * Sets the row of the raw transcript of an attempt from unwanted to
 * deleted, after its object was deleted, in a change to its task that
 * appends no event. A row in another state stays as it is, so a repeat
 * changes nothing, and so does an attempt that has no row. A text with a
 * zero character names no run, so its attempt has no row.
 */
export const transcriptDeleted = storeInput(
  Schema.Struct({ run: Name.run }),
  (run: string, _attempt: number) => ({ run }),
  Effect.fnUntraced(function* (
    { run }: { readonly run: string },
    _run: unknown,
    attempt: number,
  ) {
    // The task of the row, read without a lock. A row never changes its task.
    // Why no query for a text with a zero character: the database refuses
    // it, and it names no run.
    const [row] = holdsZero(run)
      ? []
      : yield* (yield* Database).query(
          'select task from transcripts where run = $1 and attempt = $2',
          [run, attempt],
        )
    if (row === undefined) return
    yield* withTask(String(row.task), ({ tx }) =>
      tx.query(
        `update transcripts set state = 'deleted'
        where run = $1 and attempt = $2 and state = 'unwanted'`,
        [run, attempt],
      ),
    ).pipe(
      // Why a defect: the row refers to its task, so the task is there.
      Effect.catchTag('NotFoundError', (error) => Effect.die(error)),
    )
  }),
  // A text with a zero character names no run, so its attempt has no row.
  () => Effect.void,
)

/**
 * The attempts among `attempts` whose row of the raw transcript is deleted,
 * in the order of the runs and the attempts.
 */
export const deletedTranscripts = storeInput(
  Schema.Struct({ run: Schema.Array(Name.run) }),
  (attempts: ReadonlyArray<TranscriptAttempt>) => ({
    run: attempts.map(({ run }) => run),
  }),
  Effect.fnUntraced(function* (
    _input: { readonly run: ReadonlyArray<string> },
    attempts: ReadonlyArray<TranscriptAttempt>,
  ) {
    // Why without a text with a zero character: the database refuses it, and
    // it names no run.
    const named = attempts.filter(({ run }) => !holdsZero(run))
    if (named.length === 0) return []
    const rows = yield* (yield* Database).query(
      `select run, attempt from transcripts
      where state = 'deleted'
        and (run, attempt) in (select * from unnest($1::text[], $2::int[]))
      order by run, attempt`,
      [named.map(({ run }) => run), named.map(({ attempt }) => attempt)],
    )
    return rows.map(
      (row): TranscriptAttempt => ({
        run: String(row.run),
        attempt: Number(row.attempt),
      }),
    )
  }),
  // An attempt whose run names nothing has no row, and the others of the
  // list are answered without it.
  (
    { path: [, at] },
    attempts,
  ): Effect.Effect<
    ReadonlyArray<TranscriptAttempt>,
    DatabaseError | NoAnswerError,
    Database
  > => deletedTranscripts(attempts.filter((_, place) => place !== at)),
)
