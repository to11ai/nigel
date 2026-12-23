import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'

test('warns without vetoing a smaller suite and names missing quarantine details', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync('.amp/in/orb-backup/review-')
  t.after(() => rmSync(cwd, { recursive: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd })
  git('init', '-q')
  const file = `${cwd}/suite.test.ts`
  writeFileSync(
    file,
    `it.effect('one', check)\nassert.strictEqual(a, b)\nconst numRuns = 100\n`,
  )
  writeFileSync(`${cwd}/result.golden`, 'old')
  writeFileSync(
    `${cwd}/loop.test.ts`,
    'for (const n of [25, 100, 200]) check(n)',
  )
  const guards = `${cwd}/packages/engine/test/guards`
  mkdirSync(guards, { recursive: true })
  const baseline = `${guards}/testing-baseline.json`
  writeFileSync(baseline, '[\n  "first",\n  "last"\n]\n')
  git('add', '.')
  const base = git('write-tree').toString().trim()
  const review = () =>
    spawnSync(process.execPath, [resolve('scripts/test-review.ts'), base], {
      cwd,
      encoding: 'utf8',
    })
  assert.equal(review().stdout, '')
  writeFileSync(baseline, '[\n  "first"\n]\n')
  assert.equal(review().stdout, '')
  writeFileSync(baseline, '["other", "last"]\n')
  assert.match(review().stdout, /testing-baseline.json.*approval/)
  writeFileSync(`${cwd}/loop.test.ts`, 'for (const n of [25]) check(n)')
  assert.match(review().stdout, /loop.test.ts:1 .*generator/)
  writeFileSync(
    file,
    `const numRuns = 10\ntest.skip('two', { timeout: 500 }, check) // owner: alice; reason: race\n`,
  )
  writeFileSync(`${cwd}/result.golden`, 'new')
  const result = review()
  assert.equal(result.status, 0, result.stderr)
  for (const warning of [
    'check removed',
    'case removed',
    'generator',
    'timeout',
    'golden',
    'skip',
    'missing exit condition',
  ]) {
    assert.ok(result.stdout.includes(warning), result.stdout)
  }
  assert.doesNotMatch(result.stdout, /missing (owner|reason)/)
  writeFileSync(
    file,
    `it.effect.skip('one', check) // owner: alice; reason: clock doesn't advance; exit condition: runner's clock advances\n`,
  )
  const documented = review().stdout
  assert.match(documented, /review skip/)
  assert.doesNotMatch(documented, /missing/)
  writeFileSync(
    file,
    `test.skip('// owner: alice', check)\ntest('slow', check, 5000)\n`,
  )
  const held = review().stdout
  assert.match(held, /missing owner/)
  assert.match(held, /missing reason/)
  assert.match(held, /suite.test.ts:2: check timeout/)
  writeFileSync(file, `test('quarantine is a word', check)\n`)
  assert.doesNotMatch(review().stdout, /missing/)
})
