import { Deferred, Effect } from 'effect'
import type { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type { HarnessAdapter } from '../../src/harness/types.ts'

// Why: the suite ceiling interrupts a missing receipt. Name only the
// milestone and attempt, never the prompt or the contents of a reply.
export const awaiting = <A, E>(name: string, work: Effect.Effect<A, E>) =>
  Effect.onInterrupt(work, () =>
    Effect.sync(() => console.error(`Still waiting for ${name}`)),
  )

type Delivery = NonNullable<
  Parameters<typeof fakeHarnessAdapter>[0]['delivery']
>

export function firstPrompt(
  run: string,
  attempt: number,
  hold: ReturnType<Delivery> = {},
) {
  const key = `${run}:${attempt}:message:1`
  const offered = Deferred.makeUnsafe<void>()
  const accepted = Deferred.makeUnsafe<void>()
  const adapter = (fake: HarnessAdapter): HarnessAdapter => ({
    ...fake,
    start: (spec) =>
      Effect.map(fake.start(spec), (session) => ({
        ...session,
        send: (text, id) =>
          Effect.tap(session.send(text, id), (answer) =>
            id === key && answer === 'next_turn'
              ? Deferred.succeed(accepted, undefined)
              : Effect.void,
          ),
      })),
  })
  return {
    adapter,
    // The fake records the offer before consulting its delivery script.
    delivery(id: string) {
      if (id !== key) return {}
      Deferred.doneUnsafe(offered, Effect.void)
      return hold
    },
    offered: awaiting(`prompt offer ${key}`, Deferred.await(offered)),
    accepted: awaiting(`prompt acceptance ${key}`, Deferred.await(accepted)),
  }
}
