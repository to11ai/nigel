import { type Clock, Effect, Metric } from 'effect'
import { defaults } from '../store/defaults.ts'

export function recordDuration(
  operation:
    | 'startup'
    | 'readiness'
    | 'first_output'
    | 'turn'
    | 'interrupt'
    | 'session_cleanup'
    | 'sandbox_cleanup',
  outcome: 'success' | 'timeout' | 'incomplete' | 'interrupted' | 'forced',
  nanos: bigint,
) {
  const duration = Metric.histogram('nigel.runner.duration_ms', {
    attributes: { operation, outcome },
    boundaries: [
      10,
      100,
      1000,
      5000,
      10000,
      30000,
      60000,
      defaults.runner.startMs,
    ],
  })
  return Metric.update(duration, Number(nanos) / 1e6).pipe(
    Effect.provideService(Metric.CurrentMetricAttributes, {}),
    Effect.ignoreCause,
  )
}

export function turnTimings(time: Clock.Clock) {
  let turn: { start: bigint; number: number; output?: bigint } | undefined
  let pending: typeof turn
  let interrupted: bigint | undefined

  const finish = (
    outcome: 'success' | 'incomplete' | 'forced' | 'timeout',
    delivered?: number,
  ) => {
    const end = time.monotonicTimeNanosUnsafe()
    const since = interrupted
    interrupted = undefined
    const wait =
      since === undefined
        ? Effect.void
        : recordDuration(
            'interrupt',
            outcome === 'forced' ? 'timeout' : outcome,
            end - since,
          )
    // A repeated idle can settle an interrupt without taking a queued send.
    if (!turn || (delivered !== undefined && delivered < turn.number))
      return wait
    const { start, output } = turn
    // The next send can precede the idle report that separates the turns.
    turn =
      pending && delivered !== undefined && delivered < pending.number
        ? pending
        : undefined
    pending = undefined
    const missing = outcome === 'timeout' ? 'timeout' : 'incomplete'
    return Effect.all(
      [
        wait,
        recordDuration(
          'first_output',
          output === undefined ? missing : 'success',
          (output ?? end) - start,
        ),
        recordDuration(
          'turn',
          since !== undefined && outcome === 'success'
            ? 'interrupted'
            : outcome,
          end - start,
        ),
      ],
      { discard: true },
    )
  }

  return {
    send(number: number) {
      const sent = { start: time.monotonicTimeNanosUnsafe(), number }
      if (!turn || turn.number === number) turn = sent
      else pending = sent
    },
    output() {
      if (turn) turn.output ??= time.monotonicTimeNanosUnsafe()
    },
    interrupt() {
      interrupted ??= time.monotonicTimeNanosUnsafe()
    },
    finish,
  }
}
