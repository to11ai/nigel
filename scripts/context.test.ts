import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

function checkout(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync('.amp/in/orb-backup/context-')
  t.after(() => rmSync(cwd, { recursive: true }))
  function put(file: string, text: string) {
    mkdirSync(dirname(`${cwd}/${file}`), { recursive: true })
    writeFileSync(`${cwd}/${file}`, text)
  }
  put('AGENTS.md', 'Read the design')
  put('docs/agents/development.md', 'Check before committing')
  put('.agents/skills/implement/SKILL.md', 'Implement')
  put('packages/engine/src/AGENTS.md', 'Keep the interface stable')
  put('packages/other/AGENTS.md', 'Unrelated')
  put('packages/engine/src/value.ts', 'export const value = 1')
  put('packages/engine/src/api.ts', `export { value } from './value.ts'`)
  put('packages/engine/src/other.ts', `import './value.ts'`)
  put('packages/engine/test/api.test.ts', `import '../src/api.ts'`)
  put('design.md', 'Use two')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  )
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env })
  git('init', '-q')
  git('add', '.')
  const commit = () =>
    git(
      '-c',
      'user.name=alice',
      '-c',
      'user.email=alice@example.org',
      'commit',
      '--no-gpg-sign',
      '-qm',
      'base',
      '--allow-empty',
    )
  commit()
  const facts = {
    ticket: 10,
    scope: 'Change the value',
    files: ['packages/engine/src/value.ts'],
    decisions: ['Use three'],
    skills: ['implement'],
    evidence: ['design.md'],
  }
  function run(previous?: string) {
    return spawnSync(
      process.execPath,
      [resolve('scripts/context.ts'), 'HEAD', ...(previous ? [previous] : [])],
      {
        cwd,
        env: { ...env, GIT_DIR: 'absent/.git' },
        encoding: 'utf8',
        input: JSON.stringify({ ...facts, chat: 'private' }),
      },
    )
  }
  return { cwd, git, commit, facts, run, put }
}

test('a fresh checkout can resume from facts and inspect conflicting evidence', (t) => {
  const { cwd, git, facts, run } = checkout(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const { required, relevant, onDemand } = JSON.parse(result.stdout)
  assert.equal(required.base, git('rev-parse', 'HEAD').toString().trim())
  assert.equal(required.scope, facts.scope)
  assert.deepEqual(required.decisions, facts.decisions)
  assert.deepEqual(required.skills, ['.agents/skills/implement/SKILL.md'])
  assert.deepEqual(required.rules, [
    'AGENTS.md',
    'docs/agents/development.md',
    'packages/engine/src/AGENTS.md',
  ])
  assert.deepEqual(relevant.callers, [
    'packages/engine/src/api.ts',
    'packages/engine/src/other.ts',
  ])
  assert.deepEqual(relevant.tests, ['packages/engine/test/api.test.ts'])
  assert.equal(
    readFileSync(`${cwd}/${onDemand.evidence[0]}`, 'utf8'),
    'Use two',
  )
  assert.doesNotMatch(result.stdout, /private|Unrelated/)
})

test('resume rejects changed decisions and even a new base with the same tree', (t) => {
  const { commit, facts, run } = checkout(t)
  const { id } = JSON.parse(run().stdout)
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.equal(run(id).status, 0)
  facts.decisions.push('Keep the old value')
  const changed = run(id)
  assert.equal(changed.status, 1)
  assert.equal(JSON.parse(changed.stdout).stale, true)
  facts.decisions.pop()
  commit()
  assert.equal(run(id).status, 1)
})

test('the compact list keeps importing tests ahead of guards and links the full path', (t) => {
  const { put, run } = checkout(t)
  put('packages/engine/src/a.ts', `import './api.ts'`)
  put('packages/engine/test/value.test.ts', `import '../src/value.ts'`)
  for (let i = 0; i < 10; i++)
    put(`packages/engine/test/guards/${i}.test.ts`, '')
  const brief = JSON.parse(run().stdout)
  assert.equal(brief.relevant.tests.length, 8)
  assert.equal(brief.relevant.callers[0], 'packages/engine/src/api.ts')
  assert.equal(brief.relevant.tests[0], 'packages/engine/test/value.test.ts')
  const full = JSON.parse(run('--full').stdout)
  assert.equal(full.id, brief.id)
  assert.equal(full.relevant.tests.length, 12)
  assert.deepEqual(full.onDemand.paths['test/api.test.ts'], [
    'src/value.ts',
    'src/api.ts',
    'test/api.test.ts',
  ])
})

test('missing guidance cannot silently narrow a handoff', (t) => {
  const { facts, run, put } = checkout(t)
  const { id } = JSON.parse(run().stdout)
  put('packages/engine/src/AGENTS.md', 'Read the changed contract')
  assert.equal(run(id).status, 1)
  facts.skills.push('missing')
  assert.equal(run().status, 1)
  facts.skills.pop()
  facts.files.push('../outside')
  assert.equal(run().status, 1)
})
