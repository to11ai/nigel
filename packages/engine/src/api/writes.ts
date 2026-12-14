import { Effect } from 'effect'
import type { Admission } from '../runs/admission.ts'
import { Database } from '../store/database.ts'
import type { Actor } from '../store/event.ts'
import type { TransactionClock } from '../store/transaction-clock.ts'
import type { ContentCheck } from './content.ts'
import { Failure } from './contract.ts'

export interface WriteOptions {
  readonly user: Pick<Actor, 'id' | 'name'>
  readonly admission: Admission['Service']
  readonly clock: TransactionClock['Service']
  readonly content: ContentCheck['Service']
}

// Track one request. Only a successful transaction body can reach COMMIT.
export function trackCommit(database: Database['Service']) {
  let committing = false
  const tracked = Database.of({
    query: database.query,
    transaction: (body) =>
      database.transaction((tx) =>
        body(tx).pipe(
          Effect.tap(
            Effect.sync(() => {
              committing = true
            }),
          ),
        ),
      ),
  })
  return {
    database: tracked,
    noAnswer: () => {
      const error = committing
        ? { code: 'outcome_unknown', message: 'The change may have committed.' }
        : { code: 'unavailable', message: 'Writes are unavailable.' }
      return Response.json(Failure.make({ error }), { status: 503 })
    },
  }
}
