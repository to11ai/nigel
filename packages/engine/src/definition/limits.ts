import type { Milliseconds } from './duration.ts'

// The default numbers of a definition. No other code of a definition holds
// one of them. The table of default numbers in docs/design/implementation.md
// holds the same numbers.
export const definitionLimits = {
  // The timeout of an action stage that declares none.
  actionTimeout: (30 * 60_000) as Milliseconds,
  // The timeout of a gate that declares none.
  gateTimeout: (7 * 86_400_000) as Milliseconds,
  // The rounds of a loop that declares no `max`.
  loopRounds: 3,
} as const
