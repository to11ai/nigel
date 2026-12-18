import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

export function noHarness(t: TestContext) {
  const bin = mkdtempSync(join(tmpdir(), 'actions-'))
  for (const name of ['claude', 'codex'])
    writeFileSync(join(bin, name), '#!/bin/sh\n: > "$0.started"\nexit 1\n', {
      mode: 0o755,
    })
  t.after(() => {
    try {
      for (const name of ['claude', 'codex'])
        assert.equal(existsSync(join(bin, `${name}.started`)), false, name)
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
  return bin
}
