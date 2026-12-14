import type { Admission } from '../runs/admission.ts'
import type { Actor } from '../store/event.ts'
import type { TransactionClock } from '../store/transaction-clock.ts'
import type { ContentCheck } from './content.ts'

export interface WriteOptions {
  readonly user: Pick<Actor, 'id' | 'name'>
  readonly admission: Admission['Service']
  readonly clock: TransactionClock['Service']
  readonly content: ContentCheck['Service']
}
