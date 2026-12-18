import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const fixture = readFileSync('evaluations/review/costs.json', 'utf8')
function score(input: string) {
  return JSON.parse(
    execFileSync(process.execPath, ['evaluations/review/score.ts'], {
      input,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
}

test('rescore downstream work once across reviewers, excluding baseline and legitimate repairs', () => {
  const result = score(fixture)
  assert.deepEqual(score(fixture), result)
  const { combined, nigel, greptile, bugbot } = result
  assert.equal(combined.falseAlarms, 4)
  assert.equal(combined.dismissals, 1)
  assert.equal(combined.affectedPRs, 2)
  assert.equal(combined.edits, 2)
  assert.equal(nigel.edits, 2)
  assert.equal(greptile.edits, 1)
  assert.equal(bugbot.edits, 1)
  assert.deepEqual(combined.reverted, { files: 1, added: 5, deleted: 2 })
  assert.deepEqual(combined.retained, { files: 2, added: 3, deleted: 1 })
  assert.equal(combined.regressions, 1)
  assert.deepEqual(combined.shared, ['mixed'])
  assert.deepEqual(combined.metrics.humanMinutes, {
    known: 3,
    total: 4,
    sum: 12,
  })
  assert.deepEqual(combined.metrics.ciRuns, { known: 3, total: 4, sum: 2 })
  const runs = combined.usage['model-a/investigation']
  assert.deepEqual(runs.input, { known: 2, total: 3, sum: 150 })
  assert.equal(runs.cached.sum, 40)
  assert.equal(runs.output.sum, 15)
  assert.equal(runs.failed, 1)
  assert.equal(runs.retries, 1)
  assert.equal(runs.billedMicros.sum, 0)
  assert.equal(runs.subscriptionUnits.sum, 3)
  assert.equal(bugbot.usage['model-a/investigation'].input.sum, null)
})

test('losing a receipt reduces coverage without inventing a zero', () => {
  const evidence = JSON.parse(fixture)
  delete evidence.work.reply.runs[2].output
  delete evidence.work.keep.runnerMinutes
  const { combined } = score(JSON.stringify(evidence))
  assert.deepEqual(combined.usage['model-a/investigation'].output, {
    known: 1,
    total: 3,
    sum: 5,
  })
  assert.deepEqual(combined.metrics.runnerMinutes, {
    known: 2,
    total: 4,
    sum: 7,
  })
  assert.deepEqual(combined.metrics.delayMinutes, {
    known: 3,
    total: 4,
    sum: 21,
  })
  assert.deepEqual(combined.judgments, {
    false: 6,
    valid: 1,
    duplicate: 1,
    optional: 1,
    unresolved: 1,
  })
})

test('conflicting judgments cannot authorize attribution', () => {
  const evidence = JSON.parse(fixture)
  evidence.claims.push({ reviewer: 'bugbot', work: 'reply', judgment: 'valid' })
  assert.throws(() => score(JSON.stringify(evidence)), /Conflicting judgments/)
})

test('a second ledger ID cannot hide a conflicting judgment on the same root', () => {
  const evidence = JSON.parse(fixture)
  evidence.work.alias = { ...evidence.work.reply, runs: [] }
  evidence.claims.push({ reviewer: 'bugbot', work: 'alias', judgment: 'valid' })
  assert.throws(() => score(JSON.stringify(evidence)), /Duplicate work root/)

  evidence.work.alias.revision = 'b'
  assert.equal(score(JSON.stringify(evidence)).combined.dismissals, 1)
})
