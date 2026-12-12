import { Effect, Schema } from 'effect'
import { cursorOf } from '../store/cursor.ts'
import { Database } from '../store/database.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { Name } from '../store/input.ts'
import { taskExists } from '../store/thread.ts'
import { ownerInput } from './input.ts'
import { structured } from './prompt.ts'

type Receipt = PayloadOf<'steering.delivered'>['messages'][number]

/** The evidence for each steering message, linked to the thread by cursor. */
export const readSteering = ownerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    Effect.gen(function* () {
      const database = yield* Database
      return yield* database.transaction((tx) =>
        Effect.gen(function* () {
          // Why one snapshot: a heartbeat changes the row and appends its
          // receipt together. Neither half can be read without the other.
          yield* tx.query(
            'set transaction isolation level repeatable read, read only',
          )
          yield* taskExists(tx, task)
          const rows = yield* tx.query(
            `select run, number, kind, events, text = '' as removed, handed_at, delivered_at from steering
            where task = $1 order by run, number`,
            [task],
          )
          const receipts = new Map<string, Receipt['way']>()
          for (const { event } of yield* structured(
            tx,
            task,
            "e.type = 'steering.delivered'",
            [],
          )) {
            if (event.type !== 'steering.delivered') continue
            const { messages } =
              event.payload as PayloadOf<'steering.delivered'>
            for (const { id, way } of messages)
              receipts.set(`${event.run}:${id}`, way)
          }
          return rows.map((row) => {
            const run = String(row.run)
            const id = Number(row.number)
            const kind = row.kind as Receipt['kind']
            const events = (row.events as string[]).map((position) =>
              cursorOf(task, Number(position)),
            )
            const message = { run, id, kind, events }
            if (row.removed) return { ...message, state: 'removed' } as const
            const way = receipts.get(`${run}:${id}`)
            if (way !== undefined)
              return { ...message, state: 'delivered', way } as const
            if (row.delivered_at !== null)
              return {
                ...message,
                state: 'unconfirmed_at_attempt_end',
              } as const
            return {
              ...message,
              state: row.handed_at === null ? 'queued' : 'pending',
            } as const
          })
        }),
      )
    }),
)
