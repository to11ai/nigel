import type { Usage } from '../store/event-types.ts'

/** What the harness reported before the attempt ended. */
export interface AttemptUsage {
  readonly run: string
  readonly attempt: number
  readonly source: 'harness' | null
  readonly coverage: 'complete' | 'partial' | 'unknown'
  readonly usage: Usage
}

/** Counts of the same model and kind add, both within and across attempts. */
export function tokenTotals(tokens: Usage['tokens']): Usage['tokens'] {
  const counts = new Map<string, Usage['tokens'][number]>()
  for (const count of tokens) {
    const pair = JSON.stringify([count.model, count.kind])
    const before = counts.get(pair)
    counts.set(
      pair,
      before === undefined
        ? count
        : { ...before, count: before.count + count.count },
    )
  }
  return [...counts.values()]
}

/** Each attempt starts a fresh session and keeps its last cumulative cost. */
export function taskUsage(attempts: ReadonlyArray<AttemptUsage>) {
  let usd: number | null = null
  for (const { usage } of attempts) {
    if (usage.cost !== undefined) usd = (usd ?? 0) + usage.cost.usd
  }
  return {
    attempts,
    tokens: tokenTotals(attempts.flatMap(({ usage }) => usage.tokens)),
    usd,
  }
}
