import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import {
  caseInventory,
  demonstratedReuse,
  preparationCache,
  preparationKeys,
} from './ci-prepare.ts'

const main = { event: 'push', ref: 'refs/heads/main' }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'preparation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  mkdirSync(source)
  writeFileSync(join(source, 'module'), 'original')
  const shared = join(root, 'shared')
  const target = join(root, 'target')
  return { cache: preparationCache(shared), source, shared, target }
}

test('only a main push can populate or replace shared Vitest transforms', (t) => {
  const { cache, source, target } = fixture(t)
  const pr = { event: 'pull_request', ref: main.ref }
  assert.equal(cache.save(pr, 'transforms', 'key', source), 'denied')
  assert.equal(cache.restore('transforms', 'key', target), false)
  assert.equal(cache.save(main, 'transforms', 'key', source), 'saved')
  writeFileSync(join(source, 'module'), 'replacement')
  for (const writer of [pr, { ...main, ref: 'refs/heads/topic' }]) {
    assert.equal(cache.save(writer, 'transforms', 'key', source), 'denied')
  }
  assert.equal(cache.restore('transforms', 'key', target), true)
  assert.equal(readFileSync(join(target, 'module'), 'utf8'), 'original')
})

test('no partial or altered cache entry reaches a fresh checkout', (t) => {
  const { cache, source, shared, target } = fixture(t)
  for (const kind of ['store', 'transforms', 'schemas'] as const) {
    assert.equal(cache.save(main, kind, 'key', source), 'saved')
    const entry = join(shared, kind)
    const file = join(entry, 'module')
    if (process.platform !== 'win32') {
      const mode = lstatSync(entry).mode
      chmodSync(entry, mode ^ 0o002)
      assert.equal(cache.restore(kind, 'key', target), false)
      assert.equal(existsSync(target), false)
      chmodSync(entry, mode)
      const original = lstatSync(file).mode
      chmodSync(file, original | 0o4000)
      assert.equal(cache.restore(kind, 'key', target), false)
      assert.equal(existsSync(target), false)
      chmodSync(file, original)
    }
    writeFileSync(file, 'tampered')
    assert.equal(cache.restore(kind, 'key', target), false)
    assert.equal(existsSync(target), false)
    rmSync(file)
    assert.equal(cache.restore(kind, 'key', target), false)
    assert.equal(existsSync(target), false)
    assert.equal(cache.save(main, kind, 'key', source), 'saved')
    assert.equal(cache.restore(kind, 'key', target), true)
    assert.equal(readFileSync(join(target, 'module'), 'utf8'), 'original')
    rmSync(target, { recursive: true })
  }
})

test('a read-only nested cache directory permits a fresh rebuild', (t) => {
  if (process.platform === 'win32') return
  const { cache, source, shared, target } = fixture(t)
  mkdirSync(join(source, 'nested'))
  writeFileSync(join(source, 'nested/module'), 'original')
  assert.equal(cache.save(main, 'store', 'key', source), 'saved')
  const nested = join(shared, 'store/nested')
  chmodSync(source, 0o755)
  for (const mode of [0o555, 0o000]) {
    if (mode === 0) symlinkSync(source, join(nested, 'link'))
    chmodSync(nested, mode)
    assert.equal(cache.restore('store', 'key', target), false)
    assert.equal(existsSync(target), false)
    assert.equal(cache.save(main, 'store', 'key', source), 'saved')
    assert.equal(lstatSync(source).mode & 0o777, 0o755)
  }
  assert.equal(cache.restore('store', 'key', target), true)
})

test('changed execution inputs cannot restore stale code', (t) => {
  const { cache, source, target } = fixture(t)
  const inputs = {
    node: '24.22.3',
    pnpm: '11.29.0',
    platform: 'linux',
    arch: 'x64',
    dependencies: 'frozen installation',
    tree: 'first tree',
    checkout: '/work',
  }
  const keys = preparationKeys(inputs)
  for (const kind of ['store', 'transforms', 'schemas'] as const) {
    assert.equal(cache.save(main, kind, keys[kind], source), 'saved')
    for (const change of [
      { node: '24.22.4' },
      { pnpm: '11.29.1' },
      { platform: 'darwin' },
      { arch: 'arm64' },
      { dependencies: 'new lock' },
      ...(kind === 'store' ? [] : [{ tree: 'other tree' }]),
      ...(kind === 'transforms' ? [{ checkout: '/elsewhere' }] : []),
    ]) {
      const changed = preparationKeys({ ...inputs, ...change })
      assert.equal(cache.restore(kind, changed[kind], target), false)
    }
  }
})

function inventory(fullName: string, status = 'passed') {
  const first = { fullName: 'first', status: 'passed' }
  return caseInventory({
    success: true,
    numTotalTests: 2,
    testResults: [{ assertionResults: [first, { fullName, status }] }],
  })
}

test('a successful Vitest exit cannot hide skipped or repeated cases', () => {
  assert.equal(inventory('second').cases, 2)
  assert.throws(() => inventory('second', 'pending'), /Missing test outcome/)
  assert.throws(() => inventory('first'), /Incomplete Vitest run/)
})

test('equal case counts and restored files alone cannot prove warm reuse', () => {
  const cold = {
    tree: 'tree',
    schemas: 'build',
    ...inventory('second'),
    reads: 0,
    reusedPackages: 0,
    restored: { store: false, schemas: false, transforms: false },
    saves: { store: 'saved', schemas: 'saved', transforms: 'saved' },
  }
  const warm = {
    ...cold,
    reads: 1,
    reusedPackages: 2,
    restored: { store: true, schemas: true, transforms: true },
    saves: { store: 'denied', schemas: 'denied', transforms: 'denied' },
  }
  assert.equal(demonstratedReuse(cold, warm), true)
  const changed = { ...warm, ...inventory('third') }
  assert.equal(demonstratedReuse(cold, changed), false)
  assert.equal(demonstratedReuse(cold, { ...warm, reads: 0 }), false)
  assert.equal(demonstratedReuse(cold, { ...warm, reusedPackages: 0 }), false)
  assert.equal(
    demonstratedReuse(cold, {
      ...warm,
      restored: { ...warm.restored, schemas: false },
    }),
    false,
  )
})
