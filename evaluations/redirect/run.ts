import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (process.argv.length !== 3 || process.argv[2] !== '0') {
  console.error(
    'Refused: the pair estimate must be 0 (API budget: 0 microdollars)',
  )
  process.exit(2)
}

const revisions = [
  'e14ac5a43fead628d1a4bd2f6993ff88aac56be4',
  'bdaaa09879da06f7288610356db7584d8087be71',
]
const probe = readFileSync(join(import.meta.dirname, 'observe.ts'))
// Resolve provisioned paths before pnpm changes directory and HOME.
const mac = process.platform === 'darwin'
const { PNPM_HOME, PNPM_CONFIG_STORE_DIR, XDG_DATA_HOME, XDG_CACHE_HOME } =
  process.env
const tools = {
  PATH: process.env.PATH,
  PNPM_HOME: PNPM_HOME ? resolve(PNPM_HOME) : undefined,
  PNPM_CONFIG_STORE_DIR: PNPM_CONFIG_STORE_DIR
    ? resolve(PNPM_CONFIG_STORE_DIR)
    : undefined,
  XDG_DATA_HOME:
    XDG_DATA_HOME || join(homedir(), mac ? 'Library' : '.local/share'),
  XDG_CACHE_HOME:
    XDG_CACHE_HOME || join(homedir(), mac ? 'Library/Caches' : '.cache'),
}
const loopbackOnly = Object.values(networkInterfaces())
  .flat()
  .every((address) => address?.internal)

function replay(revision: string) {
  const start = performance.now()
  const cwd = mkdtempSync(join(tmpdir(), 'redirect-'))
  const env = { PATH: process.env.PATH, HOME: cwd, CI: 'true' }
  try {
    const archive = execFileSync(
      'git',
      [
        'archive',
        revision,
        'package.json',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'packages/engine/package.json',
        'packages/engine/tsconfig.json',
        'packages/engine/vitest.config.ts',
        'packages/engine/src',
        'packages/engine/test/fixtures/issue-to-pr',
        'packages/engine/test/helpers',
        'packages/engine/test/setup',
      ],
      { env, maxBuffer: 16 * 1024 * 1024 },
    )
    execFileSync('tar', ['-x'], { cwd, env, input: archive })
    const engine = join(cwd, 'packages/engine')
    mkdirSync(join(engine, 'test/engine'))
    writeFileSync(join(engine, 'test/engine/history.test.ts'), probe)
    execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile'], {
      cwd,
      env: { ...tools, HOME: cwd, CI: 'true' },
      stdio: ['ignore', 2, 2],
    })
    const vitest = JSON.parse(
      readFileSync(join(engine, 'node_modules/vitest/package.json'), 'utf8'),
    ).version
    const { status: exit } = spawnSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', 'test/engine/history.test.ts'],
      {
        cwd: engine,
        env,
        stdio: ['ignore', 2, 2],
      },
    )
    const outcome =
      exit === 0 ? readFileSync(join(engine, 'observation'), 'utf8') : null
    return {
      revision,
      vitest,
      exit,
      outcome,
      ms: Math.round(performance.now() - start),
    }
  } catch (error) {
    console.error(error)
    return {
      revision,
      exit: null,
      outcome: null,
      ms: Math.round(performance.now() - start),
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const rows = []
let pnpm: string | null = null
try {
  pnpm = execFileSync('pnpm', ['--version'], {
    env: tools,
    encoding: 'utf8',
  }).trim()
  for (const revision of revisions) {
    const row = replay(revision)
    rows.push(row)
    if (row.exit !== 0) break
  }
} catch (error) {
  console.error(error)
}
const complete =
  rows.length === revisions.length && rows.every((row) => row.exit === 0)
console.log(
  JSON.stringify(
    {
      case: 'redirect-v1',
      sha256: Object.fromEntries(
        ['run.ts', 'observe.ts', 'score.ts'].map((file) => [
          file,
          createHash('sha256')
            .update(
              file === 'observe.ts'
                ? probe
                : readFileSync(join(import.meta.dirname, file)),
            )
            .digest('hex'),
        ]),
      ),
      node: process.version,
      pnpm,
      loopbackOnly,
      platform: `${process.platform}-${process.arch}`,
      seed: null,
      context:
        'fixed probe, embedded PostgreSQL, offline install, one attempt per revision',
      model: null,
      apiBudgetMicros: 0,
      estimateMicros: 0,
      usage: { calls: 0, tokens: 0, apiMicros: 0, computeMicros: null },
      uncertainty: 'one public pair; no model quality estimate',
      rows,
      complete,
    },
    null,
    2,
  ),
)
if (!complete) process.exitCode = 2
