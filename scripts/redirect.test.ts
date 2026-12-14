import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('offline install sees provisioned paths but not the caller’s home or database', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'redirect-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function tool(name: string, script: string) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
  }
  tool('git', 'exit 0')
  tool('tar', '/bin/mkdir -p packages/engine/test')
  tool(
    'pnpm',
    `
    if [ "$1" = --version ]; then echo 11.29.0; exit 0; fi
    printf '%s\\n' "$*" "$HOME" "$PNPM_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$PNPM_CONFIG_STORE_DIR" "$NIGEL_TEST_DATABASE_URL" > "$0.log"
    exit 1`,
  )
  function install(paths: Record<string, string>) {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,Object.defineProperty(process,'platform',{value:'darwin'})`,
        'evaluations/redirect/run.ts',
        '0',
      ],
      {
        env: {
          PATH: dir,
          HOME: dir,
          NIGEL_TEST_DATABASE_URL: 'invalid',
          ...paths,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(result.status, 2, result.stderr)
    const [args, home, ...values] = readFileSync(
      join(dir, 'pnpm.log'),
      'utf8',
    ).split('\n')
    assert.equal(args, 'install --offline --frozen-lockfile')
    assert.ok(home && home !== dir)
    return values
  }
  assert.deepEqual(install({}), [
    '',
    `${dir}/Library`,
    `${dir}/Library/Caches`,
    '',
    '',
    '',
  ])
  assert.deepEqual(
    install({
      PNPM_HOME: '/custom',
      XDG_DATA_HOME: '/data',
      XDG_CACHE_HOME: '/cache',
      PNPM_CONFIG_STORE_DIR: '/store',
    }),
    ['/custom', '/data', '/cache', '/store', '', ''],
  )
})
