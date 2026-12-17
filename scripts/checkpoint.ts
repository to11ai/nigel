const steps = [
  'factory.approval',
  'factory.review',
  'factory.deviations',
  'factory.replacement',
  'factory.stop',
  'factory.approvalStage',
  'factory.deviationsStage',
  'factory.replacementStage',
  'factory.state',
  'factory.visits',
  'factory.stage',
  'factory.reason',
  'factory.implementVisits',
  'expiry.end',
  'expiry.result',
  'expiry.calls',
  'expiry.id',
  'expiry.submissions',
  'redirect.prompt',
  'redirect.pending',
  'redirect.result',
  'redirect.heartbeat',
  'redirect.held',
  'redirect.interrupt',
  'redirect.steering',
  'redirect.attempts',
  'redirect.ended',
  'redirect.earlyInterrupts',
  'redirect.earlyMessages',
  'redirect.finished',
  'redirect.run',
  'redirect.delivered',
  'redirect.interrupts',
  'redirect.message',
  'redirect.reminder',
] as const

export type Step = (typeof steps)[number]

const stages = new Set([
  'triage',
  'plan',
  'plan_review',
  'plan_approval',
  'plan_identity',
  'approved_plan',
  'implement',
  'check',
  'measure',
  'evaluate',
  'correct',
  'revision',
  'prepare_standards',
  'standards_review',
  'prepare_requirements',
  'requirements_review',
  'prepare_integrity',
  'integrity_review',
  'prepare_security',
  'security',
  'check_security',
  'prepare_ci_security',
  'ci_security_review',
  'prepare_comment',
  'comment_review',
  'prepare_adversarial',
  'adversarial_review',
  'prepare_ux',
  'ux_review',
  'answer',
  'review_verdict',
  'summary',
  'conformance',
  'deviations',
])
const runs = new Set([
  'queued',
  'running',
  'waiting',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
])

// Why twice: the database reporter also runs alone, and any test can print its prefix.
export function checkpoint(value: unknown) {
  if (!value || typeof value !== 'object') return
  const { step, stage, run, attempt } = value as Record<string, unknown>
  if (!steps.some((name) => name === step)) return
  return {
    step,
    stage: typeof stage === 'string' && stages.has(stage) ? stage : null,
    run: typeof run === 'string' && runs.has(run) ? run : null,
    attempt:
      typeof attempt === 'number' &&
      Number.isSafeInteger(attempt) &&
      attempt > 0
        ? attempt
        : null,
  }
}
