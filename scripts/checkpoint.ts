const steps = [
  'blocked.startup',
  'blocked.firstPrompt',
  'blocked.lock',
  'blocked.query',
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
  'comparison.reject',
  'comparison.pause',
  'comparison.state',
  'comparison.stage',
  'comparison.reason',
  'conflict.pullRequest',
  'conflict.round1Deviations',
  'conflict.round2Deviations',
  'conflict.round3Deviations',
  'conflict.round4Deviations',
  'conflict.exhaustion',
  'reviews.initialGate',
  'reviews.initialStop',
  'reviews.entry2Stop',
  'reviews.entry3Gate',
  'reviews.entry3Stop',
  'reviews.entry4Gate',
  'reviews.entry4Stop',
  'followUps.firstReview',
  'followUps.firstGate',
  'followUps.correction',
  'followUps.secondGate',
  'followUps.stop',
  'correction.initialGate',
  'correction.firstStandards',
  'correction.firstUx',
  'correction.integrity',
  'correction.correct',
  'correction.answer',
  'correction.secondStandards',
  'correction.secondUx',
  'correction.finalDecision',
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
  'heldWait.waiting',
  'heldWait.fourthHeartbeat',
  'heldWait.secondMessage',
  'heldWait.finished',
  'surviving.prompt',
  'surviving.insert',
  'surviving.finished',
  'surviving.active',
  'surviving.sessions',
  'surviving.interrupts',
  'surviving.messages',
  'surviving.sessionEnded',
  'surviving.sandboxEnded',
  'surviving.delivered',
  'surviving.notice',
  'sameHead.firstAnswer',
  'sameHead.secondGate',
  'sameHead.secondStage',
  'sameHead.thirdGate',
  'sameHead.thirdStage',
  'sameHead.fifthVerdict',
  'sameHead.stop',
  'sameHead.state',
  'sameHead.visits',
] as const

const lateHeartbeat = [
  'lateHeartbeat.startup',
  'lateHeartbeat.expiry',
  'lateHeartbeat.heartbeat',
  'lateHeartbeat.cleanup',
  'lateHeartbeat.confirm',
  'lateHeartbeat.lateConfirm',
  'lateHeartbeat.final',
  'lateHeartbeat.confirmationReplies',
  'lateHeartbeat.sessionStillOpen',
  'lateHeartbeat.sandboxClosed',
  'lateHeartbeat.eventsUnchanged',
  'lateHeartbeat.timeoutLog',
  'lateHeartbeat.sessionClosed',
] as const

export type Step = (typeof steps)[number] | (typeof lateHeartbeat)[number]

const stages = new Set([
  'triage',
  'planning',
  'plan',
  'plan_review',
  'plan_approval',
  'plan_identity',
  'approved_plan',
  'build',
  'implement',
  'check',
  'measure',
  'no_plan',
  'evaluate',
  'reviews',
  'answer',
  'confirm_follow_ups',
  'approved_follow_ups',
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
  'review_verdict',
  'correct',
  'conformance',
  'deviations',
  'confirm_without_plan',
  'pull_request',
  'eligibility',
  'merged',
  'verify_merge',
  'outcome',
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

const phases = [
  'claimPending',
  'received',
  'executing',
  'submitting',
  'returned',
] as const
export type RunnerPhase = (typeof phases)[number]

function progress(step: unknown, value: unknown) {
  if (
    step !== 'followUps.firstGate' &&
    step !== 'factory.deviations' &&
    step !== 'factory.deviationsStage' &&
    step !== 'reviews.entry2Stop'
  )
    return
  if (!value || typeof value !== 'object') return
  const { entry, phase, verdict, observation } = value as Record<
    string,
    unknown
  >
  return {
    entry:
      typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0
        ? entry
        : null,
    phase: phases.find((name) => name === phase) ?? null,
    verdict: typeof verdict === 'string' && runs.has(verdict) ? verdict : null,
    observation:
      observation === 'gate' || observation === 'stop' ? observation : null,
  }
}

const reasons = [
  'bind',
  'permissions',
  'configuration',
  'storage',
  'lock',
  'shared-memory',
  'early-close',
  'unknown',
] as const
export type PostgresReason = (typeof reasons)[number]

export function postgresFailure(value: unknown) {
  if (!value || typeof value !== 'object') return
  const { phase, reason } = value as Record<string, unknown>
  if (phase !== 'initdb' && phase !== 'start') return
  if (reasons.some((name) => name === reason)) return { phase, reason }
}

export function waitClaims(file: unknown, wait: unknown) {
  if (file !== 'test/runner/wait.test.ts' || !wait || typeof wait !== 'object')
    return
  const { phase, sessions, claims } = wait as Record<string, unknown>
  if (
    phase !== 'initial' ||
    sessions !== 0 ||
    !claims ||
    typeof claims !== 'object'
  )
    return
  const { started, empty, pending } = claims as Record<string, unknown>
  // One immediate claim and one per second over 200 advances of 100 ms.
  if (
    typeof started === 'number' &&
    Number.isInteger(started) &&
    started <= 21 &&
    typeof empty === 'number' &&
    Number.isInteger(empty) &&
    empty >= 0 &&
    typeof pending === 'boolean' &&
    empty + Number(pending) <= started
  )
    return { started, empty, pending }
}

export type WaitClaims = NonNullable<ReturnType<typeof waitClaims>>

function runnerClaims(value: unknown) {
  if (!value || typeof value !== 'object') return
  const { polls, pendingAtFirst, started, pending, empty } = value as Record<
    string,
    unknown
  >
  if (
    typeof polls === 'number' &&
    Number.isInteger(polls) &&
    polls > 0 &&
    polls <= 200 &&
    typeof pendingAtFirst === 'boolean' &&
    typeof started === 'boolean' &&
    typeof pending === 'boolean' &&
    typeof empty === 'boolean'
  )
    return { polls, pendingAtFirst, started, pending, empty }
}

export type RunnerClaims = NonNullable<ReturnType<typeof runnerClaims>>

// Why twice: the database reporter also runs alone, and any test can print its prefix.
export function checkpoint(value: unknown) {
  if (!value || typeof value !== 'object') return
  const {
    step,
    stage,
    run,
    attempt,
    progress: sample,
    runnerClaims: activity,
  } = value as Record<string, unknown>
  if (lateHeartbeat.some((name) => name === step)) return { step }
  if (!steps.some((name) => name === step)) return
  const facts = progress(step, sample)
  const claims =
    step === 'factory.review' &&
    stage === 'evaluate' &&
    run === 'queued' &&
    attempt === null &&
    runnerClaims(activity)
  return {
    step,
    ...(claims && { runnerClaims: claims }),
    ...(facts && { progress: facts }),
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
