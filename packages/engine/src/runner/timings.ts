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
  // Several sends can precede the idle reports that separate their turns.
  const starts = new Map<number, { start: bigint; output?: bigint }>()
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
    const first = starts.entries().next().value
    if (!first || (delivered !== undefined && delivered < first[0])) return wait
    const [, { start, output }] = first
    for (const number of starts.keys()) {
      if (delivered !== undefined && number > delivered) break
      starts.delete(number)
    }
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
      if (starts.size >= defaults.runner.timedTurns) return () => {}
      const sent = { start: time.monotonicTimeNanosUnsafe() }
      starts.set(number, sent)
      // A later send can reuse the number of a refused message.
      return () => {
        if (starts.get(number) === sent) starts.delete(number)
      }
    },
    output() {
      const turn = starts.values().next().value
      if (turn) turn.output ??= time.monotonicTimeNanosUnsafe()
    },
    interrupt() {
      interrupted ??= time.monotonicTimeNanosUnsafe()
    },
    finish,
  }
}
