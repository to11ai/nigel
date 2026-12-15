import { IdleStateUpdate } from '@agentclientprotocol/sdk/experimental/v2'
import { DateTime, Option, Predicate } from 'effect'
import type { StopReason } from './types.ts'

function quota(reset: unknown, seconds: unknown) {
  // The wrapper can name a later reset than the individual rate window.
  if (
    typeof reset === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(reset)
  ) {
    const parsed = DateTime.make(reset)
    if (
      Option.isSome(parsed) &&
      DateTime.formatIso(parsed.value).startsWith(reset.slice(0, 19))
    )
      return { reason: 'quota' as const, resetAt: reset }
  }
  const year10000 = 253_402_300_800
  if (typeof seconds === 'number' && seconds > 0 && seconds < year10000)
    return {
      reason: 'quota' as const,
      resetAt: DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000)),
    }
  return { reason: 'quota' as const }
}

export function claudeStop(idle: IdleStateUpdate): {
  reason: StopReason
  resetAt?: string
} {
  switch (idle.stopReason) {
    case 'end_turn':
      return { reason: 'end' }
    case 'cancelled':
      return { reason: 'cancelled' }
    case 'refusal':
      return { reason: 'refused' }
    case 'max_tokens':
    case 'max_turn_requests':
      return { reason: 'limit' }
  }
  if (!IdleStateUpdate.isError(idle) || !idle.error) return { reason: 'error' }
  const { code, data } = idle.error
  if (code === -32000) return { reason: 'login' }
  if (code === -32800) return { reason: 'cancelled' }
  const fields = Predicate.isObject(data) ? data : {}
  const rate = Predicate.isObject(fields.rateLimit)
    ? fields.rateLimit
    : undefined
  if (code === -32003) return quota(fields.resetsAt, rate?.resetsAt)
  if (code !== -32603) return { reason: 'error' }
  switch (fields.errorKind) {
    case 'rate_limit':
      return rate?.status === 'rejected'
        ? quota(fields.resetsAt, rate.resetsAt)
        : { reason: 'rate_limit' }
    case 'account_on_hold':
    case 'billing_error':
    case 'verification_required':
      return { reason: 'owner_limit' }
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'cloud_credential_error':
      return { reason: 'login' }
    case 'max_output_tokens':
      return { reason: 'limit' }
    case 'overloaded':
      return { reason: 'overloaded' }
    case 'server_error':
      return { reason: 'unreachable' }
    case 'model_not_found':
      return { reason: 'unsupported' }
    default:
      return { reason: 'error' }
  }
}
