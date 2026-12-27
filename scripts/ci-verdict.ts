import { execFileSync } from 'node:child_process'

type Pins = { base: string; head: string; tree: string }
type Result = Pins & { attempt: string; outcome: string }

const parts = ['static', 'root', 'pure', 'database', 'smoke', 'affected']

export function verdict(
  expected: Pins,
  attempt: string,
  results: Record<string, Result>,
  event = 'pull_request',
  reason = '',
) {
  const problems: string[] = []
  if (attempt !== '1') problems.push('rerun: consult attempt 1')
  for (const part of parts) {
    const result = results[part]
    if (part === 'affected' && event === 'push' && !result) {
      if (!reason.trim()) problems.push('affected: missing reason')
      continue
    }
    if (!result) {
      problems.push(`${part}: missing`)
      continue
    }
    for (const key of ['base', 'head', 'tree'] as const) {
      if (
        !/^[0-9a-f]{40}$/.test(expected[key]) ||
        result[key] !== expected[key]
      )
        problems.push(`${part}: wrong ${key}`)
    }
    if (result.attempt !== '1') problems.push(`${part}: not attempt 1`)
    if (result.outcome !== 'success') {
      const known = ['failure', 'skipped', 'cancelled'].includes(result.outcome)
      problems.push(`${part}: ${known ? result.outcome : 'unknown outcome'}`)
    }
  }
  return problems
}

if (import.meta.main) {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_RUN_ATTEMPT: attempt = '',
    GITHUB_SHA: sha = '',
    BASE: base = '',
    HEAD_SHA: head = sha,
    EXCLUSION: reason = '',
    OUTCOME: outcome,
    RESULTS,
    CHECK,
  } = process.env
  const part = process.argv[2]
  const [commit, tree, first, second, extra] = execFileSync(
    'git',
    ['show', '-s', '--format=%H %T %P', 'HEAD'],
    { encoding: 'utf8' },
  )
    .trim()
    .split(' ')
  if (commit !== sha || !tree) throw new Error('Wrong integration checkout')
  if (part === '--affected-base') {
    if (event !== 'pull_request' || !first || !second || extra)
      throw new Error('Expected a PR merge with exactly two parents')
    if (second !== head) throw new Error('Second parent differs from PR head')
    for (const parent of [first, second])
      execFileSync('git', ['cat-file', '-e', `${parent}^{tree}`])
    console.log(first)
  } else if (part) {
    const pins =
      event === 'push'
        ? { base, head: commit, tree }
        : { base: first, head: second, tree }
    console.log(
      `${part}=${JSON.stringify({ ...pins, part, attempt, outcome })}`,
    )
  } else {
    const outputs = JSON.parse(RESULTS ?? '{}')
    const results: Record<string, Result> = {}
    for (const name of parts) {
      const value =
        name === 'affected'
          ? process.env.AFFECTED
          : name === 'root'
            ? (process.env.ROOT ?? outputs[name])
            : outputs[name]
      if (!value) continue
      try {
        const result = JSON.parse(value)
        if (result?.part === name) results[name] = result
      } catch {
        // A malformed job output leaves that job missing. Check the others too.
      }
    }
    const problems = verdict(
      { base, head, tree },
      attempt,
      results,
      event,
      reason,
    )
    if (process.env.MATRIX !== 'success')
      problems.push('matrix did not succeed')
    if (process.env.EARLY !== (event === 'push' ? 'skipped' : 'success'))
      problems.push('unexpected affected job result')
    console.log(
      `### Required check: ${CHECK} · Advisory parallel verdict: ${problems.length ? 'fail' : 'pass'}`,
    )
    console.log(
      `Attempt ${attempt} · base ${base} · head ${head} · tree ${tree}`,
    )
    if (event === 'push' && reason)
      console.log(`\nAffected excluded: ${reason}`)
    for (const problem of problems) console.log(`- ${problem}`)
    if (problems.length) process.exitCode = 1
  }
}
