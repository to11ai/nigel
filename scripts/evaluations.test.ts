import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { evaluate } from './evaluations.ts'

const revision = 'a'.repeat(40)

test('a standalone skill cannot disappear from a mixed change', () => {
  assert.deepEqual(check(['docs/SKILL.md', 'scripts/ready.ts']).cases, [
    'handoffs',
    'ready',
    'redirect-v1',
  ])
  assert.deepEqual(check(['.nigel/tests/SKILL.md']).cases, [
    'handoffs',
    'process',
    'redirect-v1',
  ])
})

function check(paths: string[], options = {}, status = 0, ...args: string[]) {
  const result =
    /* external deadline: stop a stalled evaluation CLI */ spawnSync(
      process.execPath,
      ['scripts/evaluations.ts', ...args],
      {
        input: JSON.stringify({ revision, paths, ...options }),
        env: { PATH: '' },
        encoding: 'utf8',
        timeout: 10_000,
        killSignal: 'SIGKILL',
      },
    )
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('structural work needs no provider; shared changes retain focused cases and handoffs', () => {
  const structural = check(['scripts/ready.test.ts'])
  assert.equal(structural.tier, 'structural')
  assert.equal(structural.estimateMicros, 0)
  assert.equal(structural.model, null)
  const review = '.agents/skills/code-review/SKILL.md'
  assert.deepEqual(check([review]).cases, ['redirect-v1'])
  const shared = check([review, 'AGENTS.md', 'scripts/ready.ts'])
  assert.equal(shared.tier, 'shared')
  assert.deepEqual(shared.cases, ['handoffs', 'ready', 'redirect-v1'])
  assert.deepEqual(
    check(['scripts/ready.ts', 'AGENTS.md', review, review]),
    shared,
  )
  assert.deepEqual(check(['.agents/skills/to-tickets/SKILL.md']).cases, [
    'handoffs',
  ])
  assert.deepEqual(check(['.agents/skills/implement/SKILL.md']).cases, [
    'build',
  ])
  assert.equal(check(['.agents/skills/new/SKILL.md']).tier, 'shared')
  assert.equal(check(['.agents/skills/code-review/AGENTS.md']).tier, 'shared')
  assert.equal(check(['packages/engine/src/store/index.ts']).tier, 'unrelated')
  check(['./AGENTS.md'], {}, 2)
})

test('each shared lint, install and check input selects both controls on its own', () => {
  for (const path of [
    'biome.json',
    '.gitignore',
    '.npmrc',
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'turbo.json',
    'packages/engine/package.json',
    'packages/engine/tsconfig.json',
    'packages/engine/vitest.config.ts',
    '.github/workflows/check.yml',
  ]) {
    const plan = evaluate({ revision, paths: [path] }, false)
    assert.equal(plan.status, 'planned', path)
    assert.equal(plan.tier, 'shared', path)
    assert.deepEqual(plan.cases, ['handoffs', 'redirect-v1'], path)
  }
  assert.deepEqual(check(['docs/examples/biome.json']).cases, [])
})

const campaign = {
  model: 'fixture-v1',
  trials: 2,
  perCaseMicros: 84000,
  budgetMicros: 336000,
}
const paths = ['CLAUDE.md', 'scripts/ready.test.ts']

test('preflight binds approval to scope, revision, model, price and cap', () => {
  const plan = check(paths, { campaign }, 2)
  assert.equal(plan.status, 'approval-required')
  assert.equal(plan.estimateMicros, 336000)
  const approval = { id: plan.id, reference: 'offline control' }
  assert.equal(check(paths, { campaign, approval }).status, 'planned')
  for (const change of [
    { model: 'other' },
    { budgetMicros: 336001 },
    { perCaseMicros: 1 },
  ]) {
    check(paths, { campaign: { ...campaign, ...change }, approval }, 2)
  }
  check(paths, { campaign, approval, revision: 'b'.repeat(40) }, 2)
  check(paths, { model: 'fixture-v1', trials: 2 }, 2)
  check(['scripts/ready.test.ts'], { campaign }, 2)
  for (const perCaseMicros of [null, -1, 0, Number.MAX_SAFE_INTEGER]) {
    check(paths, { campaign: { ...campaign, perCaseMicros } }, 2)
  }
  assert.equal(
    check(paths, { campaign: { ...campaign, budgetMicros: 335999 } }, 2).status,
    'over-budget',
  )
})

test('a terminal report needs every distinct trial, exit and usage including failures', () => {
  const { id } = check(paths, { campaign }, 2)
  const approval = { id, reference: 'offline control' }
  const rows = ['handoffs', 'redirect-v1'].flatMap((name) =>
    [1, 2].map((trial) => ({ case: name, trial, exit: 0, apiMicros: 60000 })),
  )
  rows.push({ case: 'test:ready', trial: 1, exit: 0, apiMicros: 0 })
  const run = { id, complete: true, rows }
  function report(change: object, status = 2) {
    return check(
      paths,
      { campaign, approval, run: { ...run, ...change } },
      status,
      '--report',
    )
  }
  assert.equal(report({}, 0).actualMicros, 240000)
  assert.equal(report({ complete: false }).status, 'incomplete')
  assert.equal(report({ rows: rows.slice(1) }).actualMicros, null)
  report({ rows: [rows[1], ...rows.slice(1)] })
  report({ id: 'stale' })
  check(paths, { campaign, approval }, 2, '--report')
  const first = (changes: object) => ({
    rows: [{ ...rows[0], ...changes }, ...rows.slice(1)],
  })
  assert.equal(report(first({ exit: 1 }), 1).actualMicros, 240000)
  assert.equal(report(first({ apiMicros: null })).actualMicros, null)
  assert.equal(report(first({ apiMicros: 200000 }), 1).status, 'over-budget')
  report(first({ exit: null }))
})
