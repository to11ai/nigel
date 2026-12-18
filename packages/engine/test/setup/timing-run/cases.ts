import { it } from '@effect/vitest'
import { Effect } from 'effect'
import { it as rawTest } from 'vitest'
import { timed } from '../../helpers/timing.ts'

for (let i = 0; i < 16; i++) {
  it.live(`private control ${i}`, () => Effect.void.pipe(timed('setup')))
}

it.live('private failure', () =>
  Effect.gen(function* () {
    yield* Effect.sleep(60).pipe(timed('setup'))
    yield* Effect.sleep(30).pipe(timed('scan'))
    yield* Effect.exit(Effect.interrupt.pipe(timed('remove')))
    for (let i = 0; i < 14; i++) yield* Effect.void.pipe(timed('drop'))
    return yield* Effect.fail('private query')
  }),
)

// Why raw Vitest: the Effect adapter interrupts and finalizes the phase on
// timeout. This case must reach the reporter without observing an end.
rawTest(
  'private timeout',
  () => Effect.runPromise(Effect.never.pipe(timed('drop'))),
  100,
)
