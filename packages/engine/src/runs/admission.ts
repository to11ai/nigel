import { Context, Effect, Layer } from 'effect'
import { AttemptRefusedError } from './errors.ts'

interface Launch {
  readonly run: string
  readonly attempt: number
  readonly kind: 'sandbox' | 'session' | 'spawn'
}

export type Dispatch = <A, E, R>(
  kind: Launch['kind'],
  start: () => Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | AttemptRefusedError, R>

/** One controller. The committed attempt number is the generation of its run. */
export class Admission extends Context.Service<
  Admission,
  {
    open(run: string, attempt: number): void
    close(run: string, attempt: number): void
    forAttempt(run: string, attempt: number, onRefused: () => void): Dispatch
    readonly starting: Effect.Effect<readonly Launch[]>
  }
>()('@nigel/engine/runs/Admission') {
  static readonly layer = Layer.sync(Admission, () => {
    const current = new Map<string, number>()
    const starting = new Set<Launch>()
    return Admission.of({
      open(run, attempt) {
        current.set(run, attempt)
      },
      close(run, attempt) {
        if (current.get(run) === attempt) current.delete(run)
      },
      starting: Effect.sync(() => Array.from(starting)),
      forAttempt: (run, attempt, onRefused) => (kind, start) =>
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            if (current.get(run) !== attempt) {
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
  })
}
