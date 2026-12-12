// The reasons of a failed run: the closed list of States and events in
// docs/design/implementation.md. The API refuses every other reason. Why a
// list in the code and a pattern in the payload schema of run.ended: a later
// release adds a reason here without a new version of the event.

export const failureReasons = [
  'no_result',
  'result_invalid',
  'secret_missing',
  'command_killed',
  'setup_failed',
  'setup_timeout',
  'harness_silent',
  'interrupt_timeout',
  'harness_version',
  'tool_server',
  'quota',
  'owner_limit',
  'login',
  'provider_refused',
  'model_refused',
  'harness_limit',
  'harness_error',
  'harness_protocol',
  'could_not_run',
  'reported_could_not_run',
  'runner_lost',
  'outcome_unknown',
  'release_limit',
  'budget_time',
  'timeout',
] as const

export type FailureReason = (typeof failureReasons)[number]

export function isFailureReason(reason: string): reason is FailureReason {
  return (failureReasons as ReadonlyArray<string>).includes(reason)
}
