import { execFileSync } from 'node:child_process'

type Step = {
  name: string
  started_at: string
  completed_at: string | null
  conclusion: string | null
}

function iso(ms: number) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

class Phase {
  start = NaN
  last = NaN
  closed = false
  stopped = false
  until = NaN

  observe(at: number, closed = false) {
    if (this.stopped || !Number.isFinite(at) || at < this.last) return
    if (!Number.isFinite(this.start)) this.start = at
    this.last = at
    this.closed = closed
  }

  step(step: Step) {
    this.until = Date.parse(step.completed_at ?? '')
    this.observe(Date.parse(step.started_at))
    if (
      step.completed_at &&
      ['success', 'failure'].includes(step.conclusion ?? '')
    )
      this.observe(Date.parse(step.completed_at), true)
  }

  summary(end = this.until, live = true) {
    const state =
      !Number.isFinite(this.last) ||
      (!this.closed && (this.stopped || !live || !Number.isFinite(end)))
        ? 'insufficient_evidence'
        : !this.closed && end - this.last > 60000
          ? 'suspected_stall'
          : this.last - this.start > 60000
            ? 'slow_progress'
            : 'observed'
    return {
      start: iso(this.start),
      last: iso(this.last),
      closed: (this.closed || this.stopped) && Number.isFinite(this.last),
      state,
    }
  }
}

export function progress(steps: Step[], log: string | null) {
  const provisioning = new Phase()
  const installation = new Phase()
  const root = new Phase()
  const database = new Phase()
  const tests = new Phase()
  const cleanup = new Phase()
  const runnerCleanup = new Phase()
  const check = steps.find((step) =>
    ['Run pnpm check', 'Run ordinary checks'].includes(step.name),
  )
  for (const step of steps) {
    if (step.conclusion === 'skipped') continue
    if (step.name.startsWith('Post Run ') || step.name === 'Complete job')
      runnerCleanup.step(step)
    if (
      /^(Set up job$|Run actions\/(checkout|setup-node)@|Run pnpm\/action-setup@|Resolve factory packages$)/.test(
        step.name,
      )
    )
      provisioning.step(step)
    if (
      [
        'Install verified factory packages',
        'Run pnpm install --frozen-lockfile',
      ].includes(step.name)
    )
      installation.step(step)
  }
  const start = Date.parse(check?.started_at ?? '')
  const end = Date.parse(check?.completed_at ?? '')
  let reporter = NaN
  let lastEvent: string | null = null
  let reportComplete = NaN
  let childExited = false
  let pipesClosed = false
  let roots = 0
  let cases = 0
  for (const line of log?.split('\n') ?? []) {
    if (line.length > 180) continue
    const match =
      /^(\d{4}-\d\d-\d\dT[\d:.]+Z) check (start|elapsed|child-exit|pipes-closed|report-complete|(?:start|finish) (?:\/\/#(?:test|lint)|@nigel\/engine#(?:test|typecheck))|database-start|database-ready|tests-start|cleanup-start|cleanup-end|case) ms=\d{1,9} root=(unknown|\d{1,6}) engine=(unknown|\d{1,6})\r?$/.exec(
        line,
      )
    if (!match) continue
    const [, stamp, event, rootCount, engineCount] = match
    const at = Date.parse(stamp ?? '')
    // Why: step boundaries have only whole seconds, unlike log timestamps.
    if (!(at >= start && at < end + 1000) || at < reporter) continue
    reporter = at
    lastEvent = event ?? null
    if (event === 'child-exit') childExited = true
    if (event === 'pipes-closed') pipesClosed = true
    if (event === 'report-complete') reportComplete = at
    // Why: a cache hit finishes before Turbo replays the counts.
    if (
      !root.closed &&
      (event === 'start //#test' ||
        Number(rootCount) > roots ||
        event === 'finish //#test')
    ) {
      root.observe(at, event === 'finish //#test')
      if (Number(rootCount) > roots) roots = Number(rootCount)
    }
    if (event === 'database-start' || event === 'database-ready')
      database.observe(at, event === 'database-ready')
    if (
      !tests.closed &&
      (event === 'tests-start' ||
        event === 'case' ||
        Number(engineCount) > cases)
    ) {
      tests.observe(at)
      if (Number(engineCount) > cases) cases = Number(engineCount)
    }
    if (event === 'cleanup-start' || event === 'finish @nigel/engine#test')
      tests.closed = true
    if (event === 'cleanup-start' || event === 'cleanup-end')
      cleanup.observe(at, event === 'cleanup-end')
    // Why: task exit ends an interrupted phase without supplying its missing marker.
    if (event === 'finish @nigel/engine#test') {
      database.stopped = true
      cleanup.stopped = true
    }
  }
  // Why: the Turbo summary can supply task finishes after the pipes close.
  if (pipesClosed || Number.isFinite(reportComplete)) {
    for (const phase of [root, database, tests, cleanup]) phase.stopped = true
  }
  // Why: descendants can keep the reporter ticking after pnpm exits.
  const live = !childExited && end - reporter <= 30000
  return {
    logAvailable: log !== null,
    reporter: iso(reporter),
    lastEvent,
    reportComplete: iso(reportComplete),
    phases: {
      provisioning: provisioning.summary(),
      installation: installation.summary(),
      root: root.summary(end, live),
      database: database.summary(end, live),
      tests: tests.summary(end, live),
      cleanup: cleanup.summary(end, live),
      runnerCleanup: runnerCleanup.summary(),
    },
  }
}

if (import.meta.main) {
  const id = process.argv[2]
  if (!id || !/^\d+$/.test(id)) throw new Error('Expected an Actions job id')
  const path = `repos/{owner}/{repo}/actions/jobs/${id}`
  const job = JSON.parse(
    execFileSync('gh', ['api', path], { encoding: 'utf8' }),
  )
  const steps: Step[] = job.steps ?? []
  const legacy =
    job.name === 'check' && steps.some((step) => step.name === 'Run pnpm check')
  if (
    (job.name !== 'ordinary' && !legacy) ||
    job.workflow_name !== 'check' ||
    job.status !== 'completed'
  )
    throw new Error(
      'Expected a completed ordinary job or a legacy pnpm check job',
    )
  let log = null
  try {
    log = execFileSync(
      'gh',
      ['api', `${path}/logs`, '--allow-escape-sequences'],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
  } catch {
    // Expired or unavailable logs leave the hosted steps usable.
  }
  console.log(
    JSON.stringify(
      {
        job: job.id,
        run: job.run_id,
        attempt: job.run_attempt,
        ...progress(steps, log),
      },
      null,
      2,
    ),
  )
}
