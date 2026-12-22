import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { occurrence, type Run } from './investigations.ts'

export type Attempt = Run & {
  workflow_id: number
  run_number: number
  head_repository: { full_name: string }
  run_started_at: string
  updated_at: string
}

export function get(path: string, paginate = false) {
  const result = spawnSync(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'GET',
      ...(paginate ? ['--paginate', '--slurp'] : []),
      `repos/to11ai/nigel/actions/${path}`,
    ],
    { cwd: import.meta.dirname, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  try {
    if (result.status === 0) return JSON.parse(result.stdout)
  } catch {
    // The response can contain private data.
  }
  throw new Error('Cannot read scheduled results from GitHub Actions')
}

function timestamp(text: string) {
  const time = Date.parse(text)
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().replace('.000Z', 'Z') !== text
  )
    throw new Error('Invalid scheduled attempt timestamp')
  return time
}

function completed(run: Attempt) {
  return (
    run.repository?.full_name === 'to11ai/nigel' &&
    run.head_repository?.full_name === 'to11ai/nigel' &&
    run.path === '.github/workflows/deterministic.yml' &&
    run.status === 'completed'
  )
}

export const conclusions = [
  'success',
  'failure',
  'timed_out',
  'cancelled',
  'skipped',
  'startup_failure',
  'stale',
  'action_required',
  'neutral',
]

export function deterministicRuns() {
  // Why: run numbers include manual runs and tags. Filtering hides gaps.
  const pages: { total_count: number; workflow_runs: Attempt[] }[] = get(
    'workflows/deterministic.yml/runs?per_page=100',
    true,
  )
  const runs = pages.flatMap((page) => page.workflow_runs)
  if (pages.some((page) => page.total_count !== runs.length))
    throw new Error('Incomplete workflow history')
  return runs
}

export function scheduled(
  workflow: number,
  expected: unknown,
  runs?: Attempt[],
) {
  if (
    !Number.isSafeInteger(workflow) ||
    workflow < 1 ||
    !Array.isArray(expected)
  )
    throw new Error('Missing approved schedule')
  runs ??= deterministicRuns()
  const ids = new Set<number>()
  const candidates = new Map<number, string>()
  const attempts: Attempt[] = []
  for (const [index, run] of runs
    .sort((a, b) => a.run_number - b.run_number)
    .entries()) {
    if (
      run.run_number !== index + 1 ||
      run.workflow_id !== workflow ||
      !Number.isSafeInteger(run.id) ||
      run.id < 1 ||
      ids.has(run.id)
    )
      throw new Error('Ambiguous workflow history')
    ids.add(run.id)
    if (run.event === 'workflow_dispatch') continue
    if (run.event === 'push') {
      if (
        completed(run) &&
        run.run_attempt === 1 &&
        run.conclusion === 'success' &&
        typeof run.head_branch === 'string' &&
        /^v[^/]*-rc[^/]*$/.test(run.head_branch)
      )
        candidates.set(run.id, run.head_sha)
      continue
    }
    if (
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      run.run_attempt > expected.length
    )
      throw new Error('Unknown attempt count')
    // The list reports only the latest result, even for a successful retry.
    for (let n = 1; n <= run.run_attempt; n++) {
      const attempt: Attempt =
        n === run.run_attempt ? run : get(`runs/${run.id}/attempts/${n}`)
      if (
        attempt.id !== run.id ||
        attempt.run_attempt !== n ||
        attempt.run_number !== run.run_number ||
        attempt.workflow_id !== workflow ||
        !completed(attempt) ||
        attempt.event !== 'schedule' ||
        attempt.head_branch !== 'main' ||
        typeof attempt.head_sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(attempt.head_sha) ||
        attempt.head_sha !== run.head_sha ||
        !conclusions.includes(attempt.conclusion)
      )
        throw new Error('Unverified scheduled attempt')
      attempts.push(attempt)
    }
  }
  const observed = attempts.map((run) => [
    run.id,
    run.run_attempt,
    run.head_sha,
    run.conclusion,
  ])
  if (!observed.length || !isDeepStrictEqual(observed, expected))
    throw new Error('Stale or missing schedule evidence')
  const failures = new Map<string, number>()
  const passes = new Map<number, { revision: string; started: number }>()
  for (const attempt of attempts) {
    const started = timestamp(attempt.run_started_at)
    const updated = timestamp(attempt.updated_at)
    if (started > updated)
      throw new Error('Inconsistent scheduled attempt times')
    if (attempt.conclusion !== 'success')
      failures.set(occurrence(attempt), updated)
    else if (attempt.run_attempt === 1)
      passes.set(attempt.id, { revision: attempt.head_sha, started })
  }
  return { failures, passes, candidates, attempts }
}
