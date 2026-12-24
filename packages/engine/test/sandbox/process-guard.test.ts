import { once } from 'node:events'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'vitest'
import { startProcess } from '../../src/sandbox/process-guard.mjs'

for (const scenario of ['persistent', 'failed']) {
  test(`the original group kill still fires after ${scenario} inspection`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'guard-'))
    const snapshots = join(dir.path, 'snapshots')
    const preload = new URL('./inspect-group.ts', import.meta.url)
    const script = fileURLToPath(
      new URL('../../src/sandbox/process-guard.mjs', import.meta.url),
    )
    const guard = startProcess(
      [process.execPath, '--import', preload.href, script, snapshots, scenario],
      {},
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      },
    )
    const control = guard.stdio[3]
    assert.instanceOf(control, Socket)
    const signal =
      /* external deadline: stop a stuck guard */ AbortSignal.timeout(4000)
    const closed = once(guard, 'close')
    const command =
      scenario === 'persistent'
        ? ['/bin/sh', '-c', "trap '' TERM; sleep 10 &"]
        : ['/bin/true']
    const killDelayMs = 1200
    try {
      control.write(
        `${JSON.stringify({ command, env: {}, cwd: dir.path, killDelayMs })}\n`,
      )
      await once(control, 'data', { signal })
      control.write('stop\n')
      assert.deepEqual(await once(guard, 'close', { signal }), [
        null,
        'SIGKILL',
      ])
      assert.strictEqual(await readFile(`${snapshots}.alive`, 'utf8'), '1199')
      const checks = (await readFile(snapshots, 'utf8')).trim().split('\n')
      if (scenario === 'persistent') {
        assert.isAtLeast(checks.length, 2)
        for (const check of checks) assert.isAbove(check.split(' ').length, 1)
      } else assert.deepEqual(checks, [String(guard.pid)])
    } finally {
      control.destroy()
      await closed
    }
  })
}
