import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { collect, type Job, type Report } from './ci-baseline.ts'
import { trials } from './ci-trials.ts'
import { incidentReport, passed, type Snapshot } from './incidents.ts'
import { campaignPhases, campaignSeed, isCaseId } from './probes.ts'
import {
  type Attempt,
  conclusions,
  deterministicRuns,
  get,
  scheduled,
} from './scheduled.ts'

type Phase = {
  phase: string
  seed: number
  workers: number
  shuffle: boolean
  order: string[]
  status: number
  outcome: string
  executionMs: number
  drops: number | null
  firstFailedCase: string | null
  firstFailedDrop: number | null
}

type Recordings = Snapshot & {
  source: 'observed' | 'fixture'
  comparison: Parameters<typeof trials>[0]
  ordinary: Report & { status: string; exit: number; durationMs: number }
  campaign: [
    Phase,
    Phase,
    Phase,
    Phase,
    {
      event: string
      run: string
      revision: string
      attempt: number
      passed: boolean
      runnerMs: number
      firstFailure: string | null
    },
  ]
  live: {
    required: string[]
    results: {
      scenario: string
      revision: string
      attempt: number
      kind: string
      outcome: string
    }[]
  }
}

function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0
}

type BlockedRun = {
  workflow: string
  run: number
  attempt: 1
  conclusion: string
}

function mainRun(
  workflow: string,
  revision: string,
  id: string,
  event: string,
  blocked: BlockedRun[],
) {
  const filter = workflow === 'check' ? '&event=push' : ''
  const pages: { total_count: number; workflow_runs: Attempt[] }[] = get(
    `workflows/${workflow}.yml/runs?head_sha=${revision}&branch=main${filter}&per_page=100`,
    true,
  )
  const runs = collect(pages, (page) => page.workflow_runs)
  return (
    firstPasses(workflow, revision, runs, blocked) &&
    runs.some((run) => String(run.id) === id && run.event === event)
  )
}

function firstPasses(
  workflow: string,
  revision: string,
  runs: Attempt[],
  blocked: BlockedRun[],
) {
  const matches = (run: Attempt) =>
    positive(run.id) &&
    run.repository?.full_name === 'to11ai/nigel' &&
    run.head_repository?.full_name === 'to11ai/nigel' &&
    run.path === `.github/workflows/${workflow}.yml` &&
    run.head_sha === revision &&
    (workflow === 'deterministic' && run.event === 'push'
      ? typeof run.head_branch === 'string' &&
        /^v[^/]*-rc[^/]*$/.test(run.head_branch)
      : run.head_branch === 'main' &&
        (workflow === 'check'
          ? run.event === 'push'
          : ['schedule', 'workflow_dispatch'].includes(run.event)))
  let success = true
  for (const run of runs) {
    if (!matches(run) || !positive(run.run_attempt)) {
      success = false
      continue
    }
    if (
      run.run_attempt === 1 &&
      run.status === 'completed' &&
      run.conclusion === 'success'
    )
      continue
    success = false
    const first: Attempt | null =
      run.run_attempt === 1 ? run : read(() => get(`runs/${run.id}/attempts/1`))
    if (
      first?.id === run.id &&
      first.run_attempt === 1 &&
      matches(first) &&
      first.event === run.event &&
      first.head_branch === run.head_branch &&
      first.status === 'completed' &&
      conclusions.includes(first.conclusion)
    )
      blocked.push({
        workflow,
        run: run.id,
        attempt: 1,
        conclusion: first.conclusion,
      })
  }
  return success
}

function ordinary(
  { ordinary: row, revision }: Recordings,
  blocked: BlockedRun[],
) {
  if (
    !mainRun('check', revision, row?.run, 'push', blocked) ||
    row.head !== revision ||
    row.integration !== revision ||
    row.attempt !== 1 ||
    row.status !== 'passed' ||
    row.exit !== 0 ||
    !positive(row.durationMs)
  )
    return null
  const pages: { total_count: number; jobs: Job[] }[] = get(
    `runs/${row.run}/attempts/1/jobs?per_page=100`,
    true,
  )
  const jobs = collect(pages, (page) => page.jobs)
  for (const name of ['ordinary', 'selection', 'check']) {
    const matches = jobs.filter((job) => job.name === name)
    const job = matches[0]
    if (
      matches.length !== 1 ||
      job?.head_sha !== revision ||
      job.run_id !== Number(row.run) ||
      job.run_attempt !== 1 ||
      job.conclusion !== 'success'
    )
      return null
  }
  return { run: Number(row.run), durationMs: row.durationMs }
}

function campaign(
  { campaign: rows, revision }: Recordings,
  blocked: BlockedRun[],
) {
  if (!mainRun('campaign', revision, rows?.[4]?.run, rows?.[4]?.event, blocked))
    return null
  if (!Array.isArray(rows) || rows.length !== 5) return null
  const [control, stress, concurrency, crash, summary] = rows
  if (
    summary.revision !== revision ||
    summary.attempt !== 1 ||
    summary.passed !== true ||
    summary.firstFailure !== null ||
    !positive(summary.runnerMs) ||
    !['schedule', 'workflow_dispatch'].includes(summary.event) ||
    !positive(control.seed) ||
    control.seed > 2147483647 ||
    (summary.event === 'schedule' &&
      control.seed !== campaignSeed(summary.run)) ||
    !crash.drops ||
    !positive(crash.drops)
  )
    return null
  const cases = new Set(control.order)
  for (const [i, row] of [control, stress, concurrency, crash].entries()) {
    const plan = campaignPhases[i]
    if (
      !plan ||
      row.phase !== plan.phase ||
      row.workers !== plan.workers ||
      row.shuffle !== plan.shuffle ||
      row.seed !== control.seed ||
      row.outcome !== 'passed' ||
      row.status !== 0 ||
      row.firstFailedCase !== null ||
      row.firstFailedDrop !== null ||
      !positive(row.executionMs) ||
      !Array.isArray(row.order) ||
      !row.order.length ||
      row.order.length > 1024 ||
      new Set(row.order).size !== row.order.length ||
      !row.order.every(isCaseId) ||
      (row !== crash &&
        (row.order.length !== cases.size ||
          !row.order.every((id) => cases.has(id))))
    )
      return null
  }
  return {
    run: Number(summary.run),
    seed: control.seed,
    drops: crash.drops,
    runnerMs: summary.runnerMs,
  }
}

function live({ live: { required, results }, revision }: Recordings) {
  if (
    !Array.isArray(required) ||
    !Array.isArray(results) ||
    required.length !== results.length ||
    new Set(required).size !== required.length
  )
    return null
  for (const scenario of required) {
    if (
      !['result', 'steering', 'isolated', 'settings control'].includes(scenario)
    )
      return null
    const row = results.find((item) => item.scenario === scenario)
    if (
      row?.revision !== revision ||
      row.attempt !== 1 ||
      row.kind !== 'live' ||
      row.outcome !== 'passed'
    )
      return null
  }
  return required
}

function compare({ comparison, revision }: Recordings) {
  const tree = execFileSync(
    'git',
    [
      '--no-lazy-fetch',
      '--no-replace-objects',
      'rev-parse',
      `${revision}^{tree}`,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim()
  if (
    comparison.pins.tree !== tree ||
    !Array.isArray(comparison.cases) ||
    !Array.isArray(comparison.faults)
  )
    return null
  const { control, candidate, observations, gaps } = trials(comparison)
  function seconds({
    availability,
    queue,
    feedback,
    verdict,
    runner,
  }: typeof control) {
    return { availability, queue, feedback, verdict, runner }
  }
  // Why: performance is advisory. Lost coverage or missing observations are not.
  return {
    tree,
    cases: comparison.cases.length,
    faults: comparison.faults.length,
    control: seconds(control),
    candidate: seconds(candidate),
    complete: !gaps.length && observations.every((row) => !row.problems.length),
  }
}

function read<T>(verify: () => T) {
  try {
    return verify()
  } catch {
    // Why: malformed evidence and subprocess errors can contain private data.
    return null
  }
}

function qualify() {
  const [revision, flag, digest, extra] = process.argv.slice(2)
  if (
    !revision ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    flag !== '--trusted-sha256' ||
    extra !== undefined
  )
    return null
  const bytes = readFileSync(0)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) return null
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const record: Recordings = JSON.parse(text)
  if (
    JSON.stringify(record) !== text.trim() ||
    record.revision !== revision ||
    (record.source !== 'fixture' && record.source !== 'observed')
  )
    return null
  const blockedRuns: BlockedRun[] = []
  const runs = read(deterministicRuns)
  const history =
    runs && read(() => scheduled(record.workflow, record.schedule, runs))
  const incidents = history && read(() => incidentReport(record, history, null))
  const deterministic = read(() => {
    if (
      !runs ||
      !firstPasses(
        'deterministic',
        revision,
        runs.filter(
          (run) =>
            run.head_sha === revision &&
            run.event !== 'schedule' &&
            (run.event === 'push' || run.head_branch === 'main'),
        ),
        blockedRuns,
      ) ||
      !history ||
      !record.candidateRun ||
      history.candidates.get(record.candidateRun) !== revision ||
      !passed(record.candidate, 'push', revision)
    )
      return null
    return {
      run: record.candidateRun,
      executionMs: record.candidate?.executionMs,
    }
  })
  const check = read(() => ordinary(record, blockedRuns))
  const campaignResult = read(() => campaign(record, blockedRuns))
  const provider = read(() => live(record))
  const comparison = read(() => compare(record))
  return {
    source: record.source,
    revision,
    ordinary: check,
    deterministic,
    incidents: incidents?.lines ?? null,
    scheduledFailures:
      history &&
      history.attempts
        .filter((attempt) => attempt.conclusion !== 'success')
        .map(({ id, head_sha, run_attempt, conclusion }) => ({
          run: id,
          revision: head_sha,
          attempt: run_attempt,
          conclusion,
        })),
    blockedRuns,
    campaign: campaignResult,
    live: provider,
    comparison,
    consistent:
      record.verification === 'sound' &&
      record.humanHold === false &&
      incidents?.held === false &&
      !!check &&
      !!deterministic &&
      !!campaignResult &&
      !!provider &&
      comparison?.complete === true,
  }
}

const result = read(qualify)
console.log(
  JSON.stringify({
    scope: 'ci-only',
    ...result,
    consistent: result?.consistent ?? false,
  }),
)
if (!result?.consistent) process.exitCode = 1
