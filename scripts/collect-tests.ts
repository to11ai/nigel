import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { run } from 'node:test'
import { checkout } from './checkout.ts'
import { type DatabaseCase, databaseTiers } from './database-inventory.ts'

const engine = 'packages/engine'

async function repository() {
  const files = globSync('scripts/*.test.ts')
  const seen = new Set<string>()
  const cases: string[] = []
  let total = 0
  for await (const { type, data } of run({ files, concurrency: true })) {
    if (type === 'test:summary' && !data.file) {
      assert(data.success, 'Repository tests failed')
      total = data.counts.tests
    }
    if (type === 'test:fail') throw Error(`Failed: ${data.file} > ${data.name}`)
    if (type !== 'test:pass') continue
    assert(
      data.file &&
        !data.nesting &&
        !data.skip &&
        !data.todo &&
        data.name !== relative('.', data.file),
      `Expected a named, top-level repository test: ${data.name}`,
    )
    const file = relative('.', data.file)
    seen.add(file)
    cases.push(`repository: ${file} > ${data.name}`)
  }
  assert.deepEqual(seen, new Set(files))
  assert.equal(total, cases.length)
  return cases
}

function media() {
  // Why a separate descriptor: each install redirects both output streams.
  const dir = resolve('.amp/out')
  mkdirSync(dir, { recursive: true })
  const names = execFileSync(
    'bash',
    [
      '-c',
      `exec 3>&1 1>&2
       bash() {
         if [[ $2 == install ]]; then printf '%s\\0' "\${scenario:?}" >&3; fi
         "$BASH" "$@"
       }
       source scripts/media-tools.test.sh`,
    ],
    { encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir } },
  ).split('\0')
  assert(names.pop() === '' && names.length, 'Missing media scenarios')
  return names.map(
    (name) => `repository: scripts/media-tools.test.sh > ${name}`,
  )
}

function definitions() {
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [`${engine}/bin/nigel.mjs`, 'test', '.nigel', '--json'],
      { encoding: 'utf8' },
    ),
  )
  const files = globSync('.nigel/tests/*.yaml')
  assert(
    result.ok &&
      result.complete &&
      files.length &&
      result.total === files.length,
  )
  const cases: string[] = result.cases.map(
    ({ name }: { name: string }) => `.nigel/tests/${name}.yaml`,
  )
  assert.deepEqual(cases.sort(), files.sort())
  return cases.map((file) => `definition: ${file}`)
}

function vitest(config: string): DatabaseCase[] {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        resolve(
          import.meta.dirname,
          '../packages/engine/test/helpers/collect.ts',
        ),
        config,
      ],
      {
        cwd: engine,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        // Why: the CI database fixture otherwise mixes progress with JSON.
        env: { ...process.env, CI: '' },
      },
    ),
  )
}

export async function collect() {
  const { git } = checkout()
  const revision = git('rev-parse', 'HEAD').trim()
  assert(!process.env.NIGEL_TEST_DATABASE_URL, 'Use embedded PostgreSQL')
  assert(!git('status', '--porcelain'), 'Expected a clean checkout')
  const cases = await repository()
  cases.push(...media(), ...definitions())
  const crash: string[] = []
  const scheduled: Record<string, string[]> = { crash }
  const ids = new Map<string, string>()
  const ordinary = vitest('vitest.config.ts')
  for (const [purpose, rows, glob] of [
    ['ordinary', ordinary, 'test/**/*.test.ts'],
    [
      'installed',
      vitest('test/e2e/acceptance.config.ts'),
      'test/e2e/*.acceptance.ts',
    ],
    [
      'harness',
      vitest('test/harness/acceptance.config.ts'),
      'test/harness/*.acceptance.ts',
    ],
    ['live', vitest('test/live/live.config.ts'), 'test/live/*.live.ts'],
    ['crash', vitest('test/crash/crash.config.ts'), 'test/crash/*.crash.ts'],
  ] as const) {
    const files = globSync(glob, { cwd: engine })
    assert(files.length, `No ${purpose} files`)
    const observed = new Set<string>()
    for (const { file, name, projectName } of rows) {
      assert(name.trim() && !file.includes(' > '))
      const key = `${file} > ${name}`
      const prior = ids.get(key)
      if (purpose === 'crash' && file.endsWith('.test.ts')) {
        assert(prior, `Unknown repeated crash check: ${key}`)
        crash.push(prior)
        continue
      }
      assert(!prior, `Duplicate: ${key}`)
      if (purpose === 'ordinary')
        assert(['pure', 'database'].includes(projectName))
      const id = `${purpose === 'ordinary' ? projectName : purpose}: ${key}`
      observed.add(file)
      cases.push(id)
      ids.set(key, id)
    }
    assert.deepEqual(observed, new Set(files))
  }
  const database = databaseTiers(
    ordinary
      .filter((row) => row.projectName === 'database')
      .map((row) => ({ ...row, file: resolve(engine, row.file) })),
  )
  const {
    scenarios,
  }: typeof import('../packages/engine/test/e2e/scenarios.ts') = await import(
    resolve(engine, 'test/e2e/scenarios.ts')
  )
  for (const [scenario, [file, ...names]] of scenarios) {
    scheduled[`e2e:${scenario}`] = names.map((name) => {
      const id = ids.get(`${file} > ${name}`)
      assert(id, `Unknown scenario: ${scenario} > ${name}`)
      return id
    })
  }
  assert.deepEqual(
    new Set(crash),
    new Set(scheduled['e2e:publication']),
    'Crash must repeat exactly the publication checks',
  )
  const workflow = readFileSync('.github/workflows/check.yml', 'utf8')
  const smoke = /--project database (\S+) \\\n\s+-t '\^([^']+)\$'/.exec(
    workflow,
  )
  assert(smoke, 'Unknown smoke command')
  const id = ids.get(`${smoke[1]} > ${smoke[2]}`)
  assert(id, 'Unknown smoke selection')
  assert(id.startsWith('database:'), 'Expected a database smoke check')
  scheduled.smoke = [id]
  const { files }: typeof import('./probes.ts') = await import(
    resolve('scripts/probes.ts')
  )
  scheduled.probes = files.flatMap((file) => {
    const matches = [...ids].filter(([key]) => key.startsWith(`${file} > `))
    assert(matches.length, `Missing probe: ${file}`)
    return matches.map(([, id]) => id)
  })
  for (const group of [cases, ...Object.values(scheduled)]) {
    assert(group.length, 'Empty collection')
    assert.equal(
      new Set(group).size,
      group.length,
      'Duplicate case in collection',
    )
    group.sort()
  }
  assert(
    !git('status', '--porcelain') &&
      git('rev-parse', 'HEAD').trim() === revision,
    'Checkout changed during collection',
  )
  return { revision, cases, scheduled, database: database.review }
}

if (import.meta.main) console.log(JSON.stringify(await collect()))
