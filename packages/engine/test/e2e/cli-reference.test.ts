import { spawnSync } from 'node:child_process'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { repositoryRoot } from '../guards/source.ts'
import { install } from './foreground.ts'

test('installed CLI runs the offline reference examples without credentials', {
  tags: ['cli-journey'],
}, async () => {
  const page = await readFile(
    join(repositoryRoot, 'docs/user/reference/cli.md'),
    'utf8',
  )
  const examples = [...page.matchAll(/^```sh\n([\s\S]*?)\n```$/gm)].flatMap(
    ([, block]) => block?.split('\n') ?? [],
  )
  // Why restrict the examples: a documentation edit must not start a
  // deployment, invoke a shell or write outside the disposable folder.
  const expected = [
    [0, { dir: 'demo' }],
    [0, { ok: true, counts: { gates: 1 } }],
    [1, { error: { code: 'init_failed' } }],
    [
      1,
      { error: { code: 'usage' }, usage: expect.stringContaining('task wait') },
    ],
  ] as const
  expect(examples).toHaveLength(expected.length)
  await using home = await mkdtempDisposable(join(tmpdir(), 'cli-reference-'))
  await install(home.path)
  for (const [i, [status, report]] of expected.entries()) {
    const line = examples[i] ?? ''
    expect(line).toMatch(/^nigel (?:(?:init|validate) demo|task wait) --json$/)
    const result =
      /* external deadline: kill a stalled installed command */ spawnSync(
        'nigel',
        line.split(' ').slice(1),
        {
          cwd: home.path,
          env: {
            HOME: home.path,
            PATH: `${home.path}/node_modules/.bin:${dirname(process.execPath)}:/usr/bin:/bin`,
            NIGEL_DATA: join(home.path, 'data'),
            CI: '1',
          },
          timeout: 15000,
          killSignal: 'SIGKILL',
          encoding: 'utf8',
        },
      )
    if (result.error) throw result.error
    expect(result.status, line).toBe(status)
    expect(result.stderr, line).toBe('')
    expect(JSON.parse(result.stdout), line).toMatchObject(report)
  }
})
