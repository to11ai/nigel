import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, hash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkout as repository } from './checkout.ts'

type Writer = { event: string; ref: string }
type Kind = 'store' | 'transforms' | 'schemas'

export function preparationKeys(inputs: {
  node: string
  pnpm: string
  platform: string
  arch: string
  dependencies: string
  tree: string
  checkout: string
}) {
  const { checkout, tree, node, pnpm, platform, arch, dependencies } = inputs
  const store = hash(
    'sha256',
    JSON.stringify([node, pnpm, platform, arch, dependencies]),
  )
  const schemas = hash('sha256', JSON.stringify([store, tree]))
  // Why: Vitest embeds the absolute module path in its transformed code.
  const transforms = hash('sha256', JSON.stringify([schemas, checkout]))
  return { store, schemas, transforms }
}

function digest(root: string) {
  if (!lstatSync(root).isDirectory()) throw Error('Expected a directory')
  const result = createHash('sha256')
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name)
    const stat = lstatSync(path)
    if (!stat.isDirectory() && !stat.isFile())
      throw Error('Unexpected link or device')
    const content = stat.isDirectory()
      ? digest(path)
      : hash('sha256', readFileSync(path))
    result.update(JSON.stringify([name, stat.mode, content]))
  }
  return result.digest('hex')
}

// Why: recursive cpSync on Node 24 can abort the process instead of throwing
// when a nested directory is unreadable. A failed read must be a cache miss.
function copyContents(source: string, target: string) {
  for (const name of readdirSync(source)) {
    const from = join(source, name)
    const to = join(target, name)
    const stat = lstatSync(from)
    if (stat.isFile()) {
      copyFileSync(from, to)
      // Why: a copy can drop permission bits and hide a changed mode.
      if (lstatSync(to).mode !== stat.mode) throw Error('File mode changed')
    } else if (stat.isDirectory()) {
      mkdirSync(to)
      copyContents(from, to)
      chmodSync(to, stat.mode)
    } else throw Error('Unexpected link or device')
  }
}

function removeDisposable(root: string) {
  const options = { recursive: true, force: true }
  try {
    rmSync(root, options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    // Why: a damaged copy can deny its owner access to nested directories.
    // Change only directories inside the disposable tree, never link targets.
    function unlock(path: string) {
      if (!lstatSync(path).isDirectory()) return
      chmodSync(path, 0o700)
      for (const name of readdirSync(path)) unlock(join(path, name))
    }
    unlock(root)
    rmSync(root, options)
  }
}

export function preparationCache(root: string) {
  // Why: the copy cannot vouch for its own key or bytes. Only this trial
  // holds the expected digests, separately from the disposable storage.
  const saved = new Map<Kind, { key: string; digest: string; mode: number }>()
  return {
    save(writer: Writer, kind: Kind, key: string, source: string) {
      if (writer.event !== 'push' || writer.ref !== 'refs/heads/main')
        return 'denied'
      const entry = join(root, kind)
      saved.delete(kind)
      try {
        const mode = lstatSync(source).mode
        const expected = digest(source)
        removeDisposable(entry)
        mkdirSync(entry, { recursive: true })
        copyContents(source, entry)
        chmodSync(entry, mode)
        saved.set(kind, { key, digest: expected, mode })
        return 'saved'
      } catch {
        return 'unavailable'
      }
    },
    restore(kind: Kind, key: string, target: string) {
      const expected = saved.get(kind)
      if (!expected || expected.key !== key) return false
      mkdirSync(target)
      try {
        // Why: copying into a fresh directory keeps its own root mode.
        const entry = join(root, kind)
        if (lstatSync(entry).mode === expected.mode) {
          copyContents(entry, target)
          if (digest(target) === expected.digest) return true
        }
      } catch {
        // An unavailable entry is a miss, even after a partial copy.
      }
      removeDisposable(target)
      return false
    },
  }
}

function inputs(checkout: string, env: NodeJS.ProcessEnv) {
  const options = {
    cwd: checkout,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  } as const
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], options).trim()
  const pnpm = execFileSync('pnpm', ['--version'], options).trim()
  const manifest = JSON.parse(
    readFileSync(join(checkout, 'package.json'), 'utf8'),
  )
  if (manifest.packageManager !== `pnpm@${pnpm}`)
    throw Error('Wrong pnpm version')
  const dependencies = execFileSync(
    'git',
    [
      'ls-files',
      '--stage',
      '--',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'package.json',
      'packages/*/package.json',
      '.npmrc',
    ],
    options,
  )
  const keys = preparationKeys({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pnpm,
    dependencies,
    tree,
    checkout,
  })
  return { tree, keys, pnpm }
}

function checkSchemas(
  engine: string,
  env: NodeJS.ProcessEnv,
  schemas: string,
  restored: boolean,
) {
  if (!restored) {
    mkdirSync(schemas)
    const built = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { publishedPayloadSchemas } from './src/store/json-schema.ts'
       console.log(JSON.stringify(publishedPayloadSchemas))`,
      ],
      { cwd: engine, env, timeout: 60_000 },
    )
    writeFileSync(join(schemas, 'events.json'), built)
  }
  const published = join(engine, 'schemas/events')
  const files = readdirSync(published).filter((file) =>
    /\.v\d+\.json$/.test(file),
  )
  const events = JSON.parse(readFileSync(join(schemas, 'events.json'), 'utf8'))
  if (
    !files.length ||
    files.length !== Object.keys(events).length ||
    files.some(
      (file) =>
        readFileSync(join(published, file), 'utf8') !==
        `${JSON.stringify(events[file], null, 2)}\n`,
    )
  )
    throw Error('Built schemas differ from the published files')
  return digest(schemas)
}

function verify(engine: string, env: NodeJS.ProcessEnv, transforms: string) {
  const report = join(engine, 'cases.json')
  const testStart = performance.now()
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      'test/store/event-types.test.ts',
      '--no-cache',
      '--fsModuleCache',
      `--fsModuleCachePath=${transforms}`,
      '--reporter=json',
      `--outputFile=${report}`,
    ],
    {
      cwd: engine,
      env: { ...env, DEBUG: 'vitest:cache:fs' },
      encoding: 'utf8',
      timeout: 60_000,
    },
  )
  const testMs = Math.round(performance.now() - testStart)
  if (result.status !== 0) {
    console.error(result.stderr, result.stdout)
    throw result.error ?? Error('Vitest failed')
  }
  return {
    testMs,
    reads: result.stderr.match(/vitest:cache:fs \[read\]/g)?.length ?? 0,
    ...caseInventory(JSON.parse(readFileSync(report, 'utf8'))),
  }
}

export function caseInventory(report: {
  success: boolean
  numTotalTests: number
  testResults: { assertionResults: { fullName: string; status: string }[] }[]
}) {
  const names = report.testResults[0]?.assertionResults.map((item) => {
    if (!item.fullName || item.status !== 'passed')
      throw Error('Missing test outcome')
    return item.fullName
  })
  if (
    !report.success ||
    report.testResults.length !== 1 ||
    !names?.length ||
    names.length !== report.numTotalTests ||
    new Set(names).size !== names.length
  )
    throw Error('Incomplete Vitest run')
  return {
    cases: names.length,
    inventory: hash('sha256', JSON.stringify(names.sort())),
  }
}

function sample(
  work: string,
  cache: ReturnType<typeof preparationCache>,
  writer: Writer,
  revision: string,
) {
  const start = performance.now()
  const checkout = join(work, 'checkout')
  const engine = join(checkout, 'packages/engine')
  mkdirSync(work)
  const env = { PATH: process.env.PATH, HOME: work, CI: 'true', NO_COLOR: '1' }
  const options = {
    cwd: checkout,
    env,
    timeout: 180_000,
    encoding: 'utf8',
  } as const
  execFileSync(
    'git',
    ['clone', '--quiet', '--no-checkout', process.cwd(), checkout],
    { ...options, cwd: work },
  )
  execFileSync('git', ['checkout', '--quiet', '--detach', revision], options)
  const { tree, keys, pnpm } = inputs(checkout, env)
  const store = join(work, 'store')
  const schemas = join(work, 'schemas')
  const transforms = join(work, 'transforms')
  const restored = {
    store: cache.restore('store', keys.store, store),
    schemas: cache.restore('schemas', keys.schemas, schemas),
    transforms: cache.restore('transforms', keys.transforms, transforms),
  }
  const installStart = performance.now()
  const install = execFileSync(
    'pnpm',
    [
      'install',
      '--frozen-lockfile',
      '--config.verifyStoreIntegrity=true',
      '--store-dir',
      store,
      '--reporter=append-only',
    ],
    options,
  )
  const installMs = Math.round(performance.now() - installStart)
  const schemaDigest = checkSchemas(engine, env, schemas, restored.schemas)
  const setupMs = Math.round(performance.now() - start)
  const verification = verify(engine, env, transforms)
  const saveStart = performance.now()
  // Why: pnpm records links to the current checkout under projects.
  rmSync(join(store, 'v11/projects'), { recursive: true, force: true })
  const saves = {
    store: cache.save(writer, 'store', keys.store, store),
    schemas: cache.save(writer, 'schemas', keys.schemas, schemas),
    transforms: cache.save(writer, 'transforms', keys.transforms, transforms),
  }
  const saveMs = Math.round(performance.now() - saveStart)
  const cleanupStart = performance.now()
  rmSync(work, { recursive: true })
  return {
    tree,
    pnpm,
    restored,
    saves,
    schemas: schemaDigest,
    reusedPackages: Number(install.match(/reused (\d+),[^\n]*done/)?.[1] ?? 0),
    ...verification,
    setupMs,
    installMs,
    saveMs,
    cleanupMs: Math.round(performance.now() - cleanupStart),
  }
}

type Evidence = Pick<
  ReturnType<typeof sample>,
  | 'tree'
  | 'inventory'
  | 'schemas'
  | 'reads'
  | 'reusedPackages'
  | 'restored'
  | 'saves'
>

export function demonstratedReuse(cold: Evidence, warm: Evidence) {
  return (
    cold.tree === warm.tree &&
    cold.inventory === warm.inventory &&
    cold.schemas === warm.schemas &&
    cold.reads === 0 &&
    cold.reusedPackages === 0 &&
    warm.reads > 0 &&
    warm.reusedPackages > 0 &&
    warm.restored.store &&
    warm.restored.schemas &&
    warm.restored.transforms &&
    warm.saves.transforms === 'denied'
  )
}

if (import.meta.main) {
  const revision = repository().git('rev-parse', 'HEAD').trim()
  const root = mkdtempSync(join(tmpdir(), 'preparation-'))
  try {
    const cache = preparationCache(join(root, 'shared'))
    const work = join(root, 'job')
    const cold = sample(
      work,
      cache,
      { event: 'push', ref: 'refs/heads/main' },
      revision,
    )
    const warm = sample(
      work,
      cache,
      { event: 'pull_request', ref: 'refs/pull/1/merge' },
      revision,
    )
    const { version: node, platform, arch } = process
    console.log(
      JSON.stringify({ revision, node, platform, arch, cold, warm }, null, 2),
    )
    if (!demonstratedReuse(cold, warm)) process.exitCode = 1
  } finally {
    removeDisposable(root)
  }
}
