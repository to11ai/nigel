import { randomUUID } from 'node:crypto'
import { Context, Effect, Schema } from 'effect'
import { engine } from '../engine/enter.ts'
import { type Masker, safe, safeReceipt } from '../runner/step.ts'
import { defaults } from '../store/defaults.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { Name, Text } from '../store/input.ts'
import { withStructure } from '../store/structure.ts'
import { eventColumns, eventOf } from '../store/thread.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import {
  checkAttempt,
  type LockedRun,
  redirectPending,
  withAttempt,
} from './fence.ts'
import { runnerInput } from './input.ts'

/** Only the controlled destination has a binding. No live tool gets one. */
export class ControlledWrite extends Context.Service<
  ControlledWrite,
  {
    /** A trusted revision, changed when the destination, account or contract changes. */
    readonly binding: number
    readonly approval:
      | {
          readonly run: string
          readonly attempt: number
          readonly runner: string
          readonly recovery: 'manual'
        }
      | undefined
    readonly masker: Masker
    readonly append: (request: {
      readonly key: string
      readonly text: string
    }) => Effect.Effect<string, 'lost'>
  }
>()('@nigel/engine/runs/ControlledWrite') {}

const incarnation = randomUUID()

const approved = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  approval: ControlledWrite['Service']['approval'],
) {
  return (
    approval?.recovery === 'manual' &&
    approval.run === run.id &&
    approval.attempt === run.attempt &&
    approval.runner === run.holder &&
    run.kind === 'agent' &&
    run.state === 'running' &&
    run.result === null &&
    !(yield* redirectPending(context, run.id))
  )
})

// The intention event is the work row. The task lock gives one worker its
// claim; only the committed dispatch gives it permission to send.
const latest = Effect.fnUntraced(function* ({ tx, task }: TaskContext) {
  const rows = yield* tx.query(
    `select ${eventColumns} from events where task = $1
    and type in ('mutation.intended','mutation.dispatched','mutation.settled','payload.removed') order by position`,
    [task.id],
  )
  return withStructure(rows.map(eventOf)).findLast(
    (event) => event.type !== 'payload.removed',
  )
})

export const intendMutation = runnerInput(
  Schema.Struct({ run: Name.run, attempt: Schema.Finite, text: Text }),
  (input) =>
    Effect.gen(function* () {
      const { approval, masker, binding } = yield* ControlledWrite
      const text = safe(masker, input.text)
      if (Buffer.byteLength(text) > defaults.runs.textBytes)
        return yield* new RunnerInputError({
          input: 'text',
          message: 'The text exceeds the limit for a message.',
        })
      return yield* withAttempt(
        input.run,
        input.attempt,
        Effect.fnUntraced(function* (context, run) {
          if (
            !(yield* approved(context, run, approval)) ||
            (yield* latest(context))
          )
            return undefined
          const id = randomUUID()
          yield* context.append({
            type: 'mutation.intended',
            run: run.id,
            attempt: input.attempt,
            actor: engine,
            trust: 'agent',
            payload: {
              id,
              binding,
              operation: 'controlled.append',
              recovery: 'manual',
              text,
            },
          })
          return id
        }),
      )
    }),
)

type Outcome = PayloadOf<'mutation.settled'>

const claim = (
  task: string,
  { approval, binding }: ControlledWrite['Service'],
) =>
  withTask(
    task,
    Effect.fnUntraced(function* (context) {
      const event = yield* latest(context)
      if (!event || event.run === undefined || event.attempt === undefined)
        return undefined
      if (event.type === 'mutation.settled')
        return (event.payload as Outcome).state
      if (event.type === 'mutation.dispatched') return 'unknown' as const
      const { run, attempt } = event
      const {
        id,
        text,
        binding: intended,
      } = event.payload as PayloadOf<'mutation.intended'>
      const locked = yield* checkAttempt(context, run, attempt).pipe(
        Effect.catchTag('AttemptRefusedError', () => Effect.undefined),
      )
      if (
        !locked ||
        binding !== intended ||
        text === undefined ||
        !(yield* approved(context, locked, approval))
      ) {
        yield* context.append({
          type: 'mutation.settled',
          actor: engine,
          run,
          attempt,
          payload: { id, state: 'cancelled' },
        })
        return 'cancelled' as const
      }
      const dispatch = randomUUID()
      yield* context.append({
        type: 'mutation.dispatched',
        actor: engine,
        run,
        attempt,
        payload: { id, dispatch, incarnation },
      })
      return { run, attempt, id, dispatch, text }
    }),
  )

export const runMutation = runnerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    Effect.gen(function* () {
      const destination = yield* ControlledWrite
      const work = yield* claim(task, destination)
      if (typeof work !== 'object') return work
      const { run, attempt, id, dispatch, text } = work
      const receipt = yield* destination.append({ key: id, text }).pipe(
        Effect.map((reply) => safeReceipt(destination.masker, reply)),
        Effect.orElseSucceed(() => undefined),
      )
      const payload: Outcome =
        receipt === undefined
          ? { id, dispatch, state: 'unknown' }
          : { id, dispatch, state: 'succeeded', receipt }
      // Evidence belongs to the dispatch even if the attempt has since ended.
      yield* withTask(task, (context) =>
        context.append({
          type: 'mutation.settled',
          actor: engine,
          run,
          attempt,
          payload,
        }),
      )
      return payload.state
    }),
)
