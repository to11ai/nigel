type CheckRun = {
  event: string
  pr?: number
  head: string
  jobs: Record<string, { outcome: string; seconds: number | null }>
}

type Delivery = { action: string; pr: number; before?: string; after?: string }

const commit = /^(?!0{40})[0-9a-f]{40}$/

export function replayCancellation(
  run: CheckRun,
  delivery: Delivery | null,
  current: { pr: number; head: string } | null,
) {
  const superseded =
    run.event === 'pull_request' &&
    delivery?.action === 'synchronize' &&
    Number.isSafeInteger(delivery.pr) &&
    delivery.pr > 0 &&
    run.pr === delivery.pr &&
    current?.pr === delivery.pr &&
    commit.test(current.head) &&
    commit.test(run.head) &&
    current.head === delivery.after &&
    run.head === delivery.before &&
    run.head !== delivery.after
  const outcomes: Record<string, string> = {}
  let runnerSeconds: number | null = 0
  for (const [name, { outcome, seconds }] of Object.entries(run.jobs)) {
    const active = outcome === 'in_progress' || outcome === 'queued'
    outcomes[name] = superseded && active ? 'cancelled' : outcome
    if (seconds === null || !Number.isFinite(seconds) || seconds < 0)
      runnerSeconds = null
    else if (runnerSeconds !== null) runnerSeconds += seconds
  }
  return { outcomes, runnerSeconds }
}
