import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

const observer = 'scripts/verification-inputs.ts'

function repository(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync('.amp/in/orb-backup/inputs-')
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { ...process.env }
  // Why: a hook can point fixture commits at the caller's index or worktree.
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key]
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  }
  function write(path: string, text: string) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
  function commit() {
    git('add', '-A')
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  function run(base: string, head: string, hook: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, [resolve(observer), base, head], {
      cwd,
      env: { ...env, ...hook },
      encoding: 'utf8',
    })
  }
  git('init', '-q')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  write(observer, readFileSync(observer, 'utf8'))
  return { git, write, commit, run, cwd }
}

test('the base inventory sees its own rewrite, removed guidance and both names of a moved check', (t) => {
  const { git, write, commit, run } = repository(t)
  const rule = '.nigel/agents/review.md'
  const measurement = 'docs/design/implementation.md'
  const override = 'docs/user/.greptile/config.json'
  const before = '.github/workflows/check.yml'
  const after = '.github/actions/check/action.yml'
  write(rule, 'private instructions')
  write(measurement, 'measure from base')
  write(before, 'private check')
  const base = commit()
  git('rm', '-q', rule, before)
  write(after, 'private check')
  write(override, 'private scope')
  write(measurement, 'measure from candidate')
  write('docs/design/http-api.md', 'unrelated')
  write(observer, `throw new Error('private candidate')`)
  write('README.md', 'unrelated')
  const head = commit()
  const result = run(base, head)
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /private/)
  const file = (revision: string, path: string) => ({
    mode: '100644',
    oid: git('rev-parse', `${revision}:${path}`),
  })
  assert.deepEqual(JSON.parse(result.stdout), {
    base,
    head,
    status: 'complete',
    changes: [
      { path: after, old: null, new: file(base, before) },
      { path: before, old: file(base, before), new: null },
      { path: rule, old: file(base, rule), new: null },
      {
        path: measurement,
        old: file(base, measurement),
        new: file(head, measurement),
      },
      { path: override, old: null, new: file(head, override) },
      { path: observer, old: file(base, observer), new: file(head, observer) },
    ],
  })
})

test('a link at an inventory root counts without following its target', (t) => {
  const { git, write, commit, run } = repository(t)
  write('target', 'private target')
  const base = commit()
  const oid = git('rev-parse', `${base}:target`)
  git('update-index', '--add', '--cacheinfo', `120000,${oid},docs/agents`)
  git('commit', '-qm', 'link guidance')
  const result = run(base, git('rev-parse', 'HEAD'))
  assert.deepEqual(JSON.parse(result.stdout).changes, [
    { path: 'docs/agents', old: null, new: { mode: '120000', oid } },
  ])
})

test('a replacement parent counts alongside the named rules it hides in either direction', (t) => {
  const { git, write, commit, run } = repository(t)
  write('docs/design/review-verdict.md', 'review')
  write('src/nested/AGENTS.md', 'guidance')
  const base = commit()
  const oid = git('rev-parse', `${base}:src/nested/AGENTS.md`)
  git('rm', '-qr', 'docs/design', 'src')
  git('update-index', '--add', '--cacheinfo', `120000,${oid},docs/design`)
  git('update-index', '--add', '--cacheinfo', `100644,${oid},src`)
  git('commit', '-qm', 'replace parents')
  const head = git('rev-parse', 'HEAD')
  for (const result of [run(base, head), run(head, base)]) {
    assert.deepEqual(
      JSON.parse(result.stdout).changes.map(
        (change: { path: string }) => change.path,
      ),
      [
        'docs/design',
        'docs/design/review-verdict.md',
        'src',
        'src/nested/AGENTS.md',
      ],
    )
  }
})

test('nested Biome and Vitest configurations count outside inventory roots', (t) => {
  const { write, commit, run } = repository(t)
  const base = commit()
  const paths = [
    '.ignore',
    'src/.biome.json',
    'src/.biome.jsonc',
    'src/.ignore',
    'src/biome.jsonc',
    'src/vite.config.cjs',
    'src/vite.config.mts',
    'src/vitest.config.cts',
    'src/vitest.config.js',
    'src/vitest.config.mjs',
    'src/vitest.config.ts',
  ]
  for (const path of paths) write(path, '{}')
  write('src/.ignore.example', 'unrelated')
  write('src/biome.jsonc.example', 'unrelated')
  write('src/vitest.config.ts.example', 'unrelated')
  const result = run(base, commit())
  assert.deepEqual(
    JSON.parse(result.stdout).changes.map(
      (change: { path: string }) => change.path,
    ),
    paths,
  )
})

test('either regular observer mode is trusted with identical bytes and mode changes count', (t) => {
  const { git, commit, run } = repository(t)
  const path = observer
  const base = commit()
  const oid = git('rev-parse', `${base}:${path}`)
  git('update-index', '--chmod=+x', path)
  git('commit', '-qm', 'make executable')
  const head = git('rev-parse', 'HEAD')
  assert.deepEqual(JSON.parse(run(base, head).stdout).changes, [
    { path, old: { mode: '100644', oid }, new: { mode: '100755', oid } },
  ])
  assert.deepEqual(JSON.parse(run(head, base).stdout).changes, [
    { path, old: { mode: '100755', oid }, new: { mode: '100644', oid } },
  ])
  git('update-index', '--add', '--cacheinfo', `120000,${oid},${path}`)
  git('commit', '-qm', 'link observer')
  assert.deepEqual(JSON.parse(run(git('rev-parse', 'HEAD'), base).stdout), {
    status: 'unknown',
  })
})

test('hook settings cannot replace the checkout or supply missing commits', (t) => {
  const local = repository(t)
  const other = repository(t)
  local.write('AGENTS.md', 'local')
  other.write('AGENTS.md', 'other')
  const base = local.commit()
  const foreign = other.commit()
  const dir = resolve(other.cwd, '.git')
  const objects = join(dir, 'objects')
  for (const hook of [
    { GIT_DIR: dir },
    { GIT_COMMON_DIR: dir },
    { GIT_OBJECT_DIRECTORY: objects },
    { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects },
  ]) {
    assert.equal(local.run(base, base, hook).status, 0)
    const result = local.run(foreign, foreign, hook)
    assert.equal(result.status, 1)
    assert.deepEqual(JSON.parse(result.stdout), { status: 'unknown' })
  }
})

test('only complete pinned trees can establish an empty inventory change', (t) => {
  const { git, write, commit, run, cwd } = repository(t)
  write('scripts/measure.json', 'rules')
  const base = commit()
  write('README.md', 'unrelated')
  const head = commit()
  write(observer, 'different observer')
  const other = commit()
  assert.deepEqual(JSON.parse(run(base, head).stdout), {
    base,
    head,
    status: 'complete',
    changes: [],
  })
  function unknown(from: string, to: string) {
    const result = run(from, to)
    assert.equal(result.status, 1)
    assert.equal(result.stderr, '')
    assert.deepEqual(JSON.parse(result.stdout), { status: 'unknown' })
  }
  unknown(other, head)
  unknown(base, 'HEAD')
  unknown(base, '0'.repeat(40))
  const oid = git('rev-parse', `${head}:scripts/measure.json`)
  rmSync(join(cwd, '.git/objects', oid.slice(0, 2), oid.slice(2)))
  unknown(base, head)
})
