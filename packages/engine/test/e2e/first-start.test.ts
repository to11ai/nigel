import { spawnSync } from 'node:child_process'
import {
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { install, launch } from './foreground.ts'

test('installed init and up finish a first task without edits or a login', async () => {
  await using home = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'first-'),
  )
  await install(home.path)
  const env = {
    HOME: home.path,
    PATH: `${home.path}/node_modules/.bin:${dirname(process.execPath)}:/usr/bin:/bin`,
    NIGEL_DATA: join(home.path, 'data'),
  }
  const doctor = spawnSync('nigel', ['doctor', '--json'], {
    cwd: home.path,
    env,
    encoding: 'utf8',
  })
  const report = JSON.parse(doctor.stdout)
  expect(report.checks).toMatchObject([
    { ok: true },
    { ok: true },
    { ok: true },
    { ok: true },
    { name: 'harness claude-code' },
  ])
  expect(doctor.status).toBe(report.checks[4].ok ? 0 : 1)
  const init = spawnSync('nigel', ['init', '--json'], {
    cwd: home.path,
    env,
    encoding: 'utf8',
  })
  expect(init.status, init.stderr).toBe(0)
  const { dir, name, files } = JSON.parse(init.stdout)
  expect(dir).toBe('.nigel')
  async function contents() {
    const root = join(home.path, dir)
    const entries = await readdir(root, {
      recursive: true,
      withFileTypes: true,
    })
    return Promise.all(
      entries
        .filter((e) => !e.isDirectory())
        .map(async (e) => {
          const path = join(e.parentPath, e.name)
          return [path.slice(root.length + 1), await readFile(path, 'utf8')]
        }),
    )
  }
  const before = await contents()
  expect(before.map(([path]) => path).sort()).toEqual(files.sort())
  await using up = await launch(home.path, { grantConsent: true })
  expect(await up.snapshot()).toMatchObject({ status: 'ready' })
  up.command(['apply'])
  const { id } = up.task('create', '--project', name, '--title', 'A first task')
  up.command(['task', 'wait', id, '--timeout', '10s'], 4)
  const gate = up.task('approval', 'show', id, 'approval')
  expect(gate.subject).toEqual({ summary: 'The fake harness did no work.' })
  up.task('approve', id, 'approval', '--digest', gate.digest)
  expect(up.task('wait', id).state).toBe('finished')
  expect(await contents()).toEqual(before)
}, 60000)
