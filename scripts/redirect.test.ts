import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const run = JSON.parse(readFileSync('evaluations/redirect/pair.json', 'utf8'))
const pair = run.rows

test('score the historical pair only after both probes finished', () => {
  function score(rows: unknown[], status: number, changes = {}) {
    const result = spawnSync(
      process.execPath,
      ['evaluations/redirect/score.ts'],
      {
        input: JSON.stringify({ ...run, rows, ...changes }),
        encoding: 'utf8',
      },
    )
    assert.equal(result.status, status, result.stderr)
    assert.equal(
      result.stdout.trim(),
      ['reproduced', 'mismatch', 'incomplete'][status],
    )
  }
  score(pair, 0)
  score([{ ...pair[0], outcome: 'no_result' }, pair[1]], 1)
  score([pair[0], { ...pair[1], outcome: 'stale_result' }], 1)
  score(pair, 2, { complete: false })
  score(pair, 2, { sha256: {} })
  score(pair, 2, { usage: null })
  score(pair.slice(0, 1), 2)
  score([pair[0], pair[0]], 2)
  score([pair[0], { ...pair[1], exit: 1 }], 2)
})

test('refuse paid or unknown estimates before consulting any tool', () => {
  for (const estimate of ['84000', '1', '-1', 'unknown', '']) {
    const result = spawnSync(
      process.execPath,
      ['evaluations/redirect/run.ts', estimate],
      {
        env: { PATH: '' },
        encoding: 'utf8',
      },
    )
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /budget/)
    assert.equal(result.stdout, '')
  }
})
