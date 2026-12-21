import { spawn, spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  readlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { expect, test } from 'vitest'
import { install } from './foreground.ts'

test('only an explicit caller can run isolated actions', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'actions-'))
  const cwd = home.path
  await install(cwd)
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    SYNTHETIC_SECRET: 'private',
    PATH: `${cwd}/node_modules/.bin:${dirname(process.execPath)}:/usr/bin:/bin`,
  }
  await mkdir(join(cwd, 'environments'))
  await mkdir(join(cwd, 'tests'))
  await writeFile(join(cwd, 'environments/desk.yaml'), 'sandbox: local\n')
  const project = (command: string) =>
    writeFile(
      join(cwd, 'project.yaml'),
      `schema: v1
name: notes
process:
  start: copy
  stages:
    copy:
      environment: desk
      timeout: 5s
      files: [brief]
      run: |
        ${command}
      artifacts: [{ file: note }]
`,
    )
  const example = `task: { title: Copy, files: { brief: 'café' } }
stages: { copy: [{ exit_code: 0 }] }
outputs: { copy: [{ note: "café!\\n" }] }
expect: { path: [copy], state: finished }
`
  await writeFile(join(cwd, 'tests/copy.yaml'), example)
  function run(status: number, ...flags: string[]) {
    const result = spawnSync('nigel', ['test', '.', '--json', ...flags], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 20000,
    })
    expect(result.status, result.stderr + result.stdout).toBe(status)
    if (flags.includes('--real-actions')) {
      expect(result.stderr).toContain('cannot resume after a crash')
      expect(result.stderr).toContain('best-effort')
    } else expect(result.stderr).toBe('')
    return JSON.parse(result.stdout)
  }
  const sentinel = join(cwd, 'sentinel')
  await writeFile(sentinel, 'unchanged')
  const copy = 'cat "$NIGEL_FILES/brief" > note && echo ! >> note'
  await project(`sleep 1 && ${copy}`)
  expect(run(0, '--real-actions').ok).toBe(true)
  await project(
    `test -z "$SYNTHETIC_SECRET" && test ! -e '${sentinel}' && ! (echo no > '${sentinel}') && ! (echo no > "$NIGEL_FILES/brief") && ${copy}`,
  )
  expect(run(0).cases[0].actions).toBeUndefined()
  expect(run(0, '--real-actions').cases[0].actions).toEqual([
    {
      stage: 'copy',
      exit_code: 0,
      files: [{ path: 'note', size: 7, digest: hash('sha256', 'café!\n') }],
    },
  ])
  expect(await readFile(sentinel, 'utf8')).toBe('unchanged')
  await project(`echo unexpected > '${sentinel}'; exit 17`)
  expect(run(0).ok).toBe(true)
  expect(await readFile(sentinel, 'utf8')).toBe('unchanged')
  const failed = run(1, '--real-actions').cases[0]
  expect(failed.actions[0].exit_code).toBe(17)
  expect(failed.problems).toContainEqual({
    kind: 'action_result',
    stage: 'copy',
    entry: 1,
  })
  expect(await readFile(sentinel, 'utf8')).toBe('unchanged')
  await project('echo wrong > note')
  expect(run(1, '--real-actions').cases[0].problems).toEqual([
    { kind: 'action_output', stage: 'copy', entry: 1 },
  ])
  await project(`${copy} && echo '{"count":2}' > "$NIGEL_RESULT_FILE"`)
  await writeFile(
    join(cwd, 'tests/copy.yaml'),
    example.replace('exit_code: 0', 'exit_code: 0, result: { count: 2 }'),
  )
  expect(run(0, '--real-actions').ok).toBe(true)
  await project(`${copy} && echo '{"count":3}' > "$NIGEL_RESULT_FILE"`)
  const mismatch = spawnSync('nigel', ['test', '.', '--real-actions'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
  })
  expect(mismatch.status).toBe(1)
  expect(mismatch.stdout).toContain(
    'Check the expected result for copy. [action_result]',
  )

  // Mask the absolute launcher for this CLI alone, leaving PATH untouched.
  const args = ['test', '.', '--json', '--real-actions']
  const denied = spawnSync(
    '/usr/bin/bwrap',
    [
      '--bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--ro-bind',
      '/bin/false',
      '/usr/bin/bwrap',
      '--',
      'nigel',
      ...args,
    ],
    { cwd, env, encoding: 'utf8', timeout: 20000 },
  )
  expect(denied.status, denied.stderr).toBe(1)
  expect(JSON.parse(denied.stdout)).toMatchObject({
    complete: false,
    cases: [],
    error: expect.stringContaining('Isolation probe failed'),
  })

  await project('exec /bin/sleep 60')
  const child = spawn('nigel', args, { cwd, env })
  const closed = once(child, 'close')
  const output = text(child.stdout)
  child.stderr.resume()
  try {
    const active = async () => {
      for (const pid of await readdir('/proc')) {
        if (!/^\d+$/.test(pid)) continue
        const folder = await readlink(`/proc/${pid}/cwd`).catch(() => '')
        if (!folder.startsWith(`${cwd}/nigel-suite-`)) continue
        const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(
          () => '',
        )
        if (status.startsWith('Name:\tsleep\n')) return pid
      }
    }
    await expect.poll(active, { timeout: 10000 }).toBeDefined()
    const pid = await active()
    expect(pid).toBeDefined()
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    expect(status).toMatch(/CapEff:\s+0+\n/)
    expect(status).toMatch(/NoNewPrivs:\s+1/)
    for (const ns of ['pid', 'net'])
      expect(await readlink(`/proc/${pid}/ns/${ns}`)).not.toBe(
        await readlink(`/proc/self/ns/${ns}`),
      )
    child.kill('SIGTERM')
    expect(await closed).toEqual([143, null])
    expect(JSON.parse(await output)).toMatchObject({
      complete: false,
      interrupted: true,
    })
    await expect
      .poll(() =>
        readFile(`/proc/${pid}/status`, 'utf8').catch((error) => error.code),
      )
      .toBe('ENOENT')
    expect(
      (await readdir(cwd)).filter((name) => name.startsWith('nigel-suite-')),
    ).toEqual([])
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM')
  }
}, 60000)
