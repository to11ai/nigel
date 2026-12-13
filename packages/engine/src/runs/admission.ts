import { Context, Effect, Layer } from 'effect'
import type {
  Database,
  DatabaseError,
  NoAnswerError,
} from '../store/database.ts'
import { detachedRisk, type Recovery } from '../store/event-types.ts'
import { AttemptRefusedError } from './errors.ts'
import { outstandingExecutions } from './executions.ts'

interface Launch {
  readonly run: string
  readonly attempt: number
  readonly kind: 'sandbox' | 'session' | 'spawn'
}

export type Dispatch = <A, E, R>(
  kind: Launch['kind'],
  start: () => Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | AttemptRefusedError, R>

/** One controller. All tasks share the same execution boundary. */
export class Admission extends Context.Service<
  Admission,
  {
    readonly recovery: typeof Recovery.Type
    /** Close before commit. The returned function retires this writer only. */
    hold(task: string): () => void
    /** Take a generation before reading candidates and check it at claim. */
    readonly select: Effect.Effect<
      | ((run: string, attempt: number, recoveryTask?: string) => boolean)
      | undefined,
      DatabaseError | NoAnswerError,
      Database
    >
    close(run: string, attempt: number): void
    invalidateRecovery(task: string): void
    canRecover(run: string, attempt: number): boolean
    forAttempt(run: string, attempt: number, onRefused: () => void): Dispatch
    readonly starting: Effect.Effect<readonly Launch[]>
  }
>()('@nigel/engine/runs/Admission') {
  static readonly layer = Layer.sync(Admission, () =>
    Admission.makeController({ policy: 'verified' }),
  )
  static readonly trustedLocal = Layer.effect(
    Admission,
    Effect.gen(function* () {
      yield* Effect.logWarning(
        `Trusted-local best effort: ${detachedRisk} Uncertain termination requires a person.`,
      )
      return Admission.makeController({
        policy: 'trusted_local',
        risk: detachedRisk,
      })
    }),
  )

  private static makeController(
    recovery: typeof Recovery.Type,
  ): Admission['Service'] {
    const current = new Map<
      string,
      { attempt: number; generation: number; recoveryTask: string | undefined }
    >()
    const starting = new Set<Launch>()
    let writers = 0
    let generation = 0
    let open = false
    return Admission.of({
      recovery,
      hold(task) {
        generation++
        open = false
        // All launch permissions expire, but an already open session on
        // another task can still receive its first prompt.
        for (const [run, entry] of current) {
          if (!entry.recoveryTask || entry.recoveryTask === task)
            current.delete(run)
        }
        writers++
        return () => {
          writers--
        }
      },
      select: Effect.gen(function* () {
        const selected = generation
        if (!open) {
          if (writers || starting.size) return
          const executions = yield* outstandingExecutions
          if (
            selected !== generation ||
            executions.some((e) => e.terminationPending)
          )
            return
          open = true
        }
        return (run: string, attempt: number, recoveryTask?: string) => {
          if (selected !== generation) return false
          current.set(run, { attempt, generation, recoveryTask })
          return true
        }
      }),
      close(run, attempt) {
        if (current.get(run)?.attempt === attempt) current.delete(run)
      },
      invalidateRecovery(task) {
        for (const entry of current.values()) {
          if (entry.recoveryTask === task) entry.recoveryTask = undefined
        }
      },
      canRecover(run, attempt) {
        const entry = current.get(run)
        return entry?.attempt === attempt && entry.recoveryTask !== undefined
      },
      starting: Effect.sync(() => Array.from(starting)),
      forAttempt: (run, attempt, onRefused) => (kind, start) =>
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            const entry = current.get(run)
            if (entry?.attempt !== attempt || entry.generation !== generation) {
              onRefused()
              return yield* new AttemptRefusedError({
                why: 'ended',
                message: 'Attempt lost before dispatch.',
              })
            }
            const launch = { run, attempt, kind }
            starting.add(launch)
            return launch
          }),
          () => start(),
          (launch) => Effect.sync(() => starting.delete(launch)),
        ),
    })
  }
}
