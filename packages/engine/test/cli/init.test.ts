import {
  mkdir,
  mkdtempDisposable,
  readdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runCli } from '../../src/cli/run.ts'

const files = [
  'project.yaml',
  'agents/worker.md',
  'environments/local.yaml',
  'tests/approved.yaml',
  'tests/rejected.yaml',
  'tests/rejected-three-times.yaml',
]

test('init creates a tested project with three approval paths', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, '_Acme API!', '.nigel')
  const lines: string[] = []
  const io = {
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => lines.push(s),
    dataDir: () => home.path,
  }
  expect(await runCli(['init', dir], io), lines.join('\n')).toBe(0)
  expect(lines.splice(0, 6)).toEqual(files.map((f) => `wrote ${join(dir, f)}`))
  expect(lines.join('\n')).toContain(
    'nigel task create --project acme-api --title "A first task"',
  )
  lines.length = 0
  expect(await runCli(['validate', dir, '--json'], io), lines.join('\n')).toBe(
    0,
  )
  expect(JSON.parse(lines.join(''))).toMatchObject({
    project: 'acme-api',
    problems: [],
  })
  lines.length = 0
  expect(await runCli(['test', dir, '--json'], io), lines.join('\n')).toBe(0)
  expect(JSON.parse(lines.join(''))).toMatchObject({
    ok: true,
    cases: [
      { name: 'approved', actual: { state: 'finished' } },
      { name: 'rejected', actual: { state: 'finished' } },
      {
        name: 'rejected-three-times',
        actual: { state: 'needs_decision', reason: 'not_passed' },
      },
    ],
  })
}, 30000)

test('init refuses hidden entries without writing and accepts an empty folder', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, '---', 'example')
  await mkdir(dir, { recursive: true })
  const hidden = join(dir, '.keep')
  await writeFile(hidden, 'keep')
  const lines: string[] = []
  const io = {
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => lines.push(s),
  }
  expect(await runCli(['init', dir], io)).toBe(1)
  expect(lines.splice(0)).toEqual([
    `error: ${dir} is not empty. nigel init writes into a new or an empty folder.`,
  ])
  expect(await readdir(dir)).toEqual(['.keep'])
  await unlink(hidden)
  expect(await runCli(['init', dir, '--json'], io)).toBe(0)
  expect(JSON.parse(lines.join(''))).toEqual({ dir, name: 'project', files })
})
