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

export function turnTimings(time: Clock.Clock, injectMidTurn: boolean) {
  // Several sends can precede the idle reports that separate their turns.
  type Start = {
    start: bigint
    output?: bigint
    confirmed: boolean
    idle?: Effect.Effect<void>
    recover?: Effect.Effect<void>
  }
  const starts = new Map<number, Start>()
  let accepted = 0
  // Before any receipt, the first send after idle is the candidate turn.
  let latestTurn = 1
  let interrupted: bigint | undefined

  const finish = (
    outcome: 'success' | 'incomplete' | 'forced' | 'timeout',
    delivered?: number,
  ) => {
    const end = time.monotonicTimeNanosUnsafe()
    // A receipt during the wait can prove an earlier idle was still queued.
    const settles = delivered === undefined || delivered >= accepted
    if (delivered !== undefined) {
      // An idle that excludes the next send proves any output seen so far
      // belonged to a restart, even if the reader saw it after dispatch.
      delete starts.get(delivered + 1)?.output
      latestTurn = Math.max(latestTurn, delivered + 1)
    }
    const since = settles ? interrupted : undefined
    if (settles) interrupted = undefined
    const wait =
      since === undefined
        ? Effect.void
        : recordDuration(
            'interrupt',
            outcome === 'forced'
              ? 'timeout'
              : outcome === 'success'
                ? 'success'
                : 'incomplete',
            end - since,
          )
    const samples = [wait]
    const missing = outcome === 'timeout' ? 'timeout' : 'incomplete'
    let counted = false
    for (const [number, sent] of starts) {
      if (delivered !== undefined && number > delivered) break
      starts.delete(number)
      // A repeated idle cannot rule out insertion. Only discard an
      // unconfirmed reminder at exit or when a send reuses its number.
      if (sent.recover && delivered === undefined) continue
      // One idle covers the turn and its joins. At exit every outstanding
      // turn lacks its own idle report.
      if (delivered !== undefined && counted) continue
      counted = true
      const { start, output } = sent
      const sample = Effect.andThen(
        recordDuration(
          'first_output',
          output === undefined ? missing : 'success',
          (output ?? end) - start,
        ),
        recordDuration(
          'turn',
          outcome === 'forced' && number !== latestTurn
            ? 'incomplete'
            : since !== undefined && outcome === 'success'
              ? 'interrupted'
              : outcome,
          end - start,
        ),
      )
      // Idle proves insertion, but a late receipt can still say the message
      // joined a restart. Keep the observed end without waiting in the reader.
      if (delivered !== undefined && !sent.confirmed) {
        sent.idle = sample
        if (sent.recover) samples.push(sent.recover)
      } else samples.push(sample)
    }
    return Effect.all(samples, { discard: true })
  }

  return {
    send(number: number) {
      const sent: Start = {
        start: time.monotonicTimeNanosUnsafe(),
        confirmed: number === 1 || !injectMidTurn,
      }
      if (starts.size < defaults.runner.timedTurns || starts.has(number))
        starts.set(number, sent)
      // A later send can reuse the number of a refused message.
      return (
        way:
          | 'next_turn'
          | 'during_turn'
          | 'not_delivered'
          | { recover: Effect.Effect<void> },
      ) => {
        if (typeof way !== 'string') {
          sent.recover = way.recover
          return sent.idle ? way.recover : Effect.void
        }
        if (way !== 'not_delivered') accepted = Math.max(accepted, number)
        if (way === 'next_turn') {
          latestTurn = Math.max(latestTurn, number)
          sent.confirmed = true
          const sample = sent.idle
          delete sent.idle
          return sample ?? Effect.void
        }
        if (starts.get(number) === sent) starts.delete(number)
        return Effect.void
      }
    },
    output(delivered: number) {
      // A skipped turn can precede the oldest start still in the map.
      const turn = starts.get(delivered + 1)
      if (turn) turn.output ??= time.monotonicTimeNanosUnsafe()
    },
    interrupt() {
      interrupted ??= time.monotonicTimeNanosUnsafe()
    },
    interruptDeadline() {
      return interrupted === undefined ? Effect.void : finish('forced')
    },
    finish,
  }
}
