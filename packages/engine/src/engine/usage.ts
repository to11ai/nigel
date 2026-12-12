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
export function tokenTotals<T extends number | string>(
  tokens: Usage['tokens'],
  format: (total: bigint) => T,
) {
  const counts = new Map<
    string,
    { model: string; kind: string; count: bigint }
  >()
  for (const { model, kind, count } of tokens) {
    const pair = JSON.stringify([model, kind])
    const before = counts.get(pair)?.count ?? 0n
    counts.set(pair, { model, kind, count: before + BigInt(count) })
  }
  return [...counts.values()].map(({ model, kind, count }) => ({
    model,
    kind,
    count: format(count),
  }))
}

/** Each attempt starts a fresh session and keeps its last cumulative cost. */
export function taskUsage(attempts: ReadonlyArray<AttemptUsage>) {
  let usd: number | null = null
  for (const { usage } of attempts) {
    if (usage.cost !== undefined) usd = (usd ?? 0) + usage.cost.usd
  }
  return {
    attempts,
    tokens: tokenTotals(
      attempts.flatMap(({ usage }) => usage.tokens),
      (total) =>
        total > Number.MAX_SAFE_INTEGER ? String(total) : Number(total),
    ),
    usd,
  }
}
