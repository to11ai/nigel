import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runCli } from '../../src/cli/run.ts'
import { repositoryRoot } from '../guards/source.ts'

test('the reference quote needs fresh approval and cannot be two kinds of gate', async () => {
  const page = await readFile(
    join(repositoryRoot, 'docs/user/reference/definitions.md'),
    'utf8',
  )
  const files = [
    ...page.matchAll(/^\*\*`([^`]+)`\*\*\n\n```yaml\n([\s\S]*?)\n```$/gm),
  ]
  expect(files.map(([, name]) => name)).toEqual([
    'quotes/project.yaml',
    'quotes/tests/revised.yaml',
  ])
  const project = files[0]?.[2] ?? ''
  await using home = await mkdtempDisposable(join(tmpdir(), 'quote-'))
  const dir = join(home.path, 'quotes')
  await mkdir(join(dir, 'tests'), { recursive: true })
  await writeFile(join(dir, 'project.yaml'), project)
  await writeFile(join(dir, 'tests/revised.yaml'), files[1]?.[2] ?? '')

  const check = async (command: 'validate' | 'test', status: number) => {
    expect(page.split('\n')).toContain(`nigel ${command} quotes --json`)
    const lines: string[] = []
    const exit = await runCli([command, dir, '--json'], {
      env: {},
      dataDir: () => home.path,
      stdout: (line) => lines.push(line),
      stderr: (line) => expect.fail(line),
    })
    expect(exit, lines.join('\n')).toBe(status)
    return JSON.parse(lines.join(''))
  }
  expect(await check('validate', 0)).toMatchObject({
    ok: true,
    counts: { gates: 2 },
    problems: [],
  })
  expect(await check('test', 0)).toMatchObject({
    passed: 1,
    cases: [
      {
        name: 'revised',
        actual: {
          path: ['review', 'quote', 'approve', 'quote', 'approve'],
          state: 'finished',
        },
      },
    ],
  })

  await writeFile(
    join(dir, 'project.yaml'),
    project.replace(/^( +)approval:/m, '$1signal: {}\n$1approval:'),
  )
  expect(await check('validate', 1)).toMatchObject({
    ok: false,
    problems: expect.arrayContaining([
      expect.objectContaining({
        code: 'schema',
        level: 'error',
        file: 'project.yaml',
        path: '/process/stages/review/loop/stages/approve',
      }),
    ]),
  })
})
