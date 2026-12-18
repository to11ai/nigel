import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

type Run = {
  id: string
  phase: string
  model: string
  failed: boolean
  retry: boolean
  input?: number
  cached?: number
}
type Work = {
  pr: number
  revision: string
  root: string
  evidence: string
  outcome: string
  regression?: boolean
  runs: Run[]
}
const {
  source,
  claims,
  work,
}: {
  source: string
  claims: { reviewer: string; work: string; judgment: string }[]
  work: Record<string, Work>
} = JSON.parse(readFileSync(0, 'utf8'))
assert.equal(source, 'synthetic')
const roots = new Set<string>()
for (const { pr, revision, root, evidence } of Object.values(work)) {
  assert(pr && revision && root && evidence)
  const key = JSON.stringify([pr, revision, root])
  assert(!roots.has(key), 'Duplicate work root')
  roots.add(key)
}
const reviewers = ['nigel', 'greptile', 'bugbot']
const judgments = ['false', 'valid', 'duplicate', 'optional', 'unresolved']
const decisions = new Map<string, string>()
for (const claim of claims) {
  assert(
    reviewers.includes(claim.reviewer) && judgments.includes(claim.judgment),
  )
  assert(Object.hasOwn(work, claim.work))
  if (claim.judgment === 'duplicate') continue
  const previous = decisions.get(claim.work)
  assert(!previous || previous === claim.judgment, 'Conflicting judgments')
  decisions.set(claim.work, claim.judgment)
}

function measure(rows: (object | null)[], keys: string[]) {
  return Object.fromEntries(
    keys.map((key) => {
      const values = rows.flatMap((row) => {
        const value = row && Reflect.get(row, key)
        if (value == null) return []
        assert(Number.isSafeInteger(value) && value >= 0)
        return [value]
      })
      return [
        key,
        {
          known: values.length,
          total: rows.length,
          sum: values.length ? values.reduce((a, b) => a + b) : null,
        },
      ]
    }),
  )
}

function score(reviewer: string) {
  const reports = claims.filter(
    (c) => reviewer === 'combined' || c.reviewer === reviewer,
  )
  const ids = new Set(
    reports.filter((c) => c.judgment === 'false').map((c) => c.work),
  )
  const rows = [...ids].map((id) => work[id])
  const shared: string[] = []
  const groups = new Map<string, (Run | null)[]>()
  const seen = new Set<string>()
  const edits = new Set<number>()
  const churn = {
    reverted: { files: 0, added: 0, deleted: 0 },
    retained: { files: 0, added: 0, deleted: 0 },
  }
  let regressions = 0
  let dismissals = 0
  for (const id of ids) {
    const row = work[id]
    const { pr, outcome } = row
    if (outcome === 'shared') shared.push(id)
    else if (outcome === 'dismissed') dismissals++
    else {
      assert(outcome === 'reverted' || outcome === 'retained')
      edits.add(pr)
      assert.equal(typeof row.regression, 'boolean')
      if (row.regression) regressions++
      for (const field of ['files', 'added', 'deleted'] as const) {
        const value = Reflect.get(row, field)
        assert(Number.isSafeInteger(value) && value >= 0)
        churn[outcome][field] += value
      }
    }
    for (const run of row.runs) {
      assert(run.id && !seen.has(run.id))
      seen.add(run.id)
      if (run.phase === 'baseline') continue
      assert(
        ['investigation', 'edit', 'verification', 'cleanup'].includes(
          run.phase,
        ),
      )
      assert(
        run.model &&
          typeof run.retry === 'boolean' &&
          typeof run.failed === 'boolean',
      )
      if (run.input != null && run.cached != null)
        assert(run.cached <= run.input)
      const group = `${run.model}/${run.phase}`
      const entries = groups.get(group) ?? []
      entries.push(outcome === 'shared' ? null : run)
      groups.set(group, entries)
    }
  }
  const usage = Object.fromEntries(
    [...groups].map(([key, runs]) => [
      key,
      {
        ...measure(runs, [
          'input',
          'cached',
          'output',
          'subscriptionUnits',
          'billedMicros',
        ]),
        failed: runs.filter((r) => r?.failed).length,
        retries: runs.filter((r) => r?.retry).length,
        unattributed: runs.filter((r) => !r).length,
      },
    ]),
  )
  return {
    judgments: Object.fromEntries(
      judgments.map((j) => [j, reports.filter((r) => r.judgment === j).length]),
    ),
    falseAlarms: ids.size,
    dismissals,
    shared,
    edits: ids.size - dismissals - shared.length,
    affectedPRs: edits.size,
    ...churn,
    regressions,
    metrics: measure(
      rows.map((r) => (r.outcome === 'shared' ? null : r)),
      ['humanMinutes', 'ciRuns', 'runnerMinutes', 'delayMinutes'],
    ),
    usage,
  }
}

console.log(
  JSON.stringify({
    source,
    ...Object.fromEntries(
      [...reviewers, 'combined'].map((name) => [name, score(name)]),
    ),
  }),
)
