import type {
  IdleStateUpdate,
  UsageUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { Predicate } from 'effect'
import type { HarnessEvent } from './types.ts'

type Usage = Extract<HarnessEvent, { type: 'usage' }>

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function snapshots() {
  let used: number | undefined
  let size: number | undefined
  return (update: UsageUpdate): Usage[] => {
    if (update.used !== undefined)
      used = count(update.used) ? update.used : undefined
    if (update.size !== undefined)
      size = count(update.size) ? update.size : undefined
    const context =
      (update.used !== undefined || update.size !== undefined) &&
      used !== undefined &&
      size !== undefined
        ? { used, size }
        : undefined
    const { cost } = update
    const usd =
      cost?.currency === 'USD' &&
      Number.isFinite(cost.amount) &&
      cost.amount >= 0
        ? cost.amount
        : undefined
    if (!context && usd === undefined && !cost) return []
    return [
      {
        type: 'usage',
        ...(context && { context }),
        ...(usd !== undefined
          ? { cost: { usd, source: 'harness' } }
          : cost && { partial: true }),
      },
    ]
  }
}

const fields = [
  ['inputTokens', 'input'],
  ['outputTokens', 'output'],
  ['cachedInputTokens', 'cache_read'],
  ['cachedWriteTokens', 'cache_write'],
] as const

export function claudeUsage(idle: IdleStateUpdate): Usage {
  // Why only these rows: the wrapper already subtracts the previous reading.
  // The two turn aggregates overlap them and cannot identify the models.
  const quota = idle._meta?.quota
  const rows = Predicate.isObject(quota) ? quota.model_usage : undefined
  if (!Array.isArray(rows) || !rows.length)
    return { type: 'usage', partial: true }
  const tokens = []
  let partial = false
  for (const row of rows) {
    if (
      !Predicate.isObject(row) ||
      typeof row.model !== 'string' ||
      !row.model ||
      !Predicate.isObject(row.token_count)
    ) {
      partial = true
      continue
    }
    for (const [field, kind] of fields) {
      const value = row.token_count[field]
      if (count(value)) tokens.push({ model: row.model, kind, count: value })
      else partial = true
    }
  }
  return {
    type: 'usage',
    ...(tokens.length && { tokens }),
    ...(partial && { partial: true }),
  }
}
