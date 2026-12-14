import { readFileSync } from 'node:fs'

const expected = [
  ['e14ac5a43fead628d1a4bd2f6993ff88aac56be4', 'stale_result'],
  ['bdaaa09879da06f7288610356db7584d8087be71', 'no_result'],
]

function parse(input: string) {
  try {
    return JSON.parse(input)
  } catch {
    return null
  }
}

function score(input: string) {
  const run = parse(input)
  if (
    run?.case !== 'redirect-v1' ||
    run.complete !== true ||
    !['node', 'pnpm', 'platform', 'context', 'uncertainty'].every(
      (key) => typeof run[key] === 'string' && run[key].trim(),
    ) ||
    typeof run.loopbackOnly !== 'boolean' ||
    run.seed !== null ||
    run.model !== null ||
    run.apiBudgetMicros !== 0 ||
    run.estimateMicros !== 0 ||
    run.usage?.calls !== 0 ||
    run.usage.tokens !== 0 ||
    run.usage.apiMicros !== 0 ||
    run.usage.computeMicros !== null ||
    !['run.ts', 'score.ts', 'observe.ts'].every(
      (file) =>
        typeof run.sha256?.[file] === 'string' &&
        /^[a-f0-9]{64}$/.test(run.sha256[file]),
    ) ||
    !Array.isArray(run.rows) ||
    run.rows.length !== expected.length
  )
    return 'incomplete'
  for (const [index, [revision]] of expected.entries()) {
    const row = run.rows[index]
    if (
      row?.revision !== revision ||
      typeof row.vitest !== 'string' ||
      !row.vitest.trim() ||
      row.exit !== 0 ||
      !Number.isSafeInteger(row.ms) ||
      row.ms < 0 ||
      !['stale_result', 'no_result'].includes(row.outcome)
    )
      return 'incomplete'
  }
  return expected.every(([, outcome], i) => run.rows[i].outcome === outcome)
    ? 'reproduced'
    : 'mismatch'
}

const verdict = score(readFileSync(0, 'utf8'))
console.log(verdict)
process.exitCode = verdict === 'reproduced' ? 0 : verdict === 'mismatch' ? 1 : 2
