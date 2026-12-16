import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { noHarness } from './fixtures/no-harness.ts'

function squash(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'verify-merge-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  function commit(message: string) {
    writeFileSync(join(cwd, 'file'), message)
    git('add', 'file')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  commit('base')
  git('switch', '-qc', 'topic')
  commit('first')
  const head = commit('second')
  const tree = git('rev-parse', 'HEAD^{tree}')
  git('switch', '-q', 'main')
  git('merge', '--squash', 'topic')
  git('commit', '-qm', 'squash')
  const landed = git('rev-parse', 'HEAD')
  git('switch', '-qc', 'other')
  commit('later')
  git('switch', '-q', 'main')
  git('merge', '--no-ff', '-qm', 'another merge', 'other')
  const tip = git('rev-parse', 'HEAD')
  const evidence = {
    repository: 'acme/api',
    number: 7,
    head,
    target: 'main',
    landed,
    tree,
  }
  const pull = {
    number: 7,
    merged: true,
    state: 'closed',
    merge_commit_sha: landed,
    head: { sha: head },
    base: { ref: 'main', repo: { full_name: 'acme/api' } },
  }
  writeFileSync(
    join(cwd, 'gh'),
    `#!/bin/sh
[ "$*" = 'api repos/acme/api/pulls/7' ] || exit 1
echo "$PULL"
`,
    { mode: 0o755 },
  )
  const bin = noHarness(t)
  function run(record: unknown = evidence, response: unknown = pull) {
    return spawnSync(process.execPath, [resolve('scripts/verify-merge.ts')], {
      cwd,
      encoding: 'utf8',
      input: JSON.stringify(record),
      env: {
        PATH: `${bin}:${cwd}:${process.env.PATH}`,
        PULL: JSON.stringify(response),
      },
    })
  }
  return { run, evidence, pull, tip, git, cwd }
}

test('verify the squash at its own revision after another merge advances main', (t) => {
  const { run, evidence, tip, git } = squash(t)
  assert.notEqual(evidence.head, evidence.landed)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { verified: true, ...evidence })
  assert.equal(git('rev-parse', 'HEAD'), tip)
})

test('signature display settings cannot change the landed tree', (t) => {
  const { run, evidence, pull, git, cwd } = squash(t)
  git('config', 'log.showSignature', 'true')
  const input = git('cat-file', 'commit', evidence.landed).replace(
    '\n\n',
    '\ngpgsig -----BEGIN SSH SIGNATURE-----\n fixture\n -----END SSH SIGNATURE-----\n\n',
  )
  const landed = execFileSync(
    'git',
    ['hash-object', '-w', '-t', 'commit', '--stdin'],
    { cwd, input, encoding: 'utf8' },
  ).trim()
  const result = run(
    { ...evidence, landed },
    { ...pull, merge_commit_sha: landed },
  )
  assert.equal(result.status, 0, result.stdout)
})

test('GitHub can return the same repository with canonical casing', (t) => {
  const { run, evidence, pull } = squash(t)
  const result = run(evidence, {
    ...pull,
    base: { ...pull.base, repo: { full_name: 'Acme/API' } },
  })
  assert.equal(result.status, 0, result.stdout)
})

test('a matching tree cannot establish provenance', (t) => {
  const { run, evidence, pull, tip } = squash(t)
  for (const response of [
    { merged: true },
    { ...pull, merged: false },
    { ...pull, state: 'open' },
    { ...pull, number: 8 },
    { ...pull, base: { ...pull.base, repo: { full_name: 'acme/web' } } },
    { ...pull, base: { ...pull.base, ref: 'release' } },
    { ...pull, head: { sha: tip } },
    { ...pull, merge_commit_sha: evidence.head },
    { ...pull, merge_commit_sha: null },
  ]) {
    const result = run(evidence, response)
    assert.equal(result.status, 1, JSON.stringify(response))
    assert.match(JSON.parse(result.stdout).reason, /GitHub/)
  }
  assert.equal(run({ merged: true }).status, 1)
  assert.equal(
    run({ ...evidence, head: undefined }, { ...pull, head: {} }).status,
    1,
  )
})

test('matching provenance cannot establish the checked tree', (t) => {
  const { run, evidence, git, pull } = squash(t)
  const tree = git('rev-parse', 'main^{tree}')
  git('replace', evidence.landed, 'main')
  const result = run({ ...evidence, tree })
  assert.equal(result.status, 1)
  assert.match(JSON.parse(result.stdout).reason, /tree/)
  const missing = '1'.repeat(40)
  assert.equal(
    run(
      { ...evidence, landed: missing },
      { ...pull, merge_commit_sha: missing },
    ).status,
    1,
  )
})
