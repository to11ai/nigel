import { existsSync, writeFileSync } from 'node:fs'
import {
  type FileHandle,
  mkdir,
  mkdtempDisposable,
  open,
  readdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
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
  const errors: string[] = []
  const io = {
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => errors.push(s),
  }
  const message = `${dir} is not empty. nigel init writes into a new or an empty folder.`
  expect(await runCli(['init', dir], io)).toBe(1)
  expect(errors.splice(0)).toEqual([`error: ${message} [init_failed]`])
  expect(lines).toEqual([])
  expect(await runCli(['init', dir, '--json'], io)).toBe(1)
  expect(errors).toEqual([])
  expect(JSON.parse(lines.splice(0).join(''))).toEqual({
    error: { code: 'init_failed', message },
  })
  for (const [signal, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    const stop = new AbortController()
    const inspecting = runCli(['init', dir, '--json'], {
      ...io,
      signal: stop.signal,
    })
    stop.abort(signal)
    expect.soft(await inspecting).toBe(status)
    expect.soft(JSON.parse(lines.splice(0).join(''))).toEqual({
      error: { code: 'interrupted', message: 'Init interrupted.' },
    })
  }
  expect(await readdir(dir)).toEqual(['.keep'])
  expect(await readFile(hidden, 'utf8')).toBe('keep')
  await unlink(hidden)
  expect(await runCli(['init', dir, '--json'], io)).toBe(0)
  expect(errors).toEqual([])
  expect(JSON.parse(lines.join(''))).toEqual({ dir, name: 'project', files })
})

test('init checks and writes the same folder across a link and ..', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const target = join(home.path, 'other', 'child')
  await mkdir(target, { recursive: true })
  await symlink(target, join(home.path, 'link'), 'dir')
  const lexical = join(home.path, 'starter')
  await mkdir(lexical)
  await writeFile(join(lexical, '.keep'), 'keep')
  const dir = `${home.path}/link/../starter`
  const lines: string[] = []
  expect(
    await runCli(['init', dir, '--json'], {
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(await readdir(lexical)).toEqual(['.keep'])
  expect(await readdir(dir)).toContain('project.yaml')
  expect(JSON.parse(lines.join('')).name).toBe('other')
})

test('init separates deployment data from the starter in both terminals', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, '.nigel')
  const lines: string[] = []
  expect(
    await runCli(['init', dir], {
      env: { HOME: home.path },
      dataDir: () => dir,
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(lines.join('\n')).toContain('in both terminals')
  expect(lines).toContain('  export NIGEL_DATA="$HOME/.nigel-data"')
  expect(lines.join('\n')).toMatch(
    /export NIGEL_DATA=.*\n {2}nigel doctor.*\n {2}nigel test/,
  )
  expect(await readdir(home.path)).toEqual(['.nigel'])
  for (const noColor of [false, true]) {
    lines.length = 0
    const target = join(home.path, noColor ? 'plain' : 'colour')
    expect(
      await runCli(['init', target], {
        tty: true,
        noColor,
        stdout: (s) => lines.push(s),
        stderr: (s) => expect.fail(s),
      }),
    ).toBe(0)
    const command = `nigel apply ${target}`
    expect(lines).toContain(
      noColor ? `  ${command}` : `  \x1b[36m${command}\x1b[0m`,
    )
  }
})

test('init skips aliases of the starter when suggesting a data folder', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, '.nigel')
  await symlink(dir, join(home.path, '.nigel-data'))
  const lines: string[] = []
  expect(
    await runCli(['init', dir], {
      env: { HOME: home.path, NIGEL_DATA: dir },
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(lines).toContain('  export NIGEL_DATA="$HOME/.nigel-data-2"')
})

test('init gives manual data guidance without an absolute HOME', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, '.nigel')
  const lines: string[] = []
  expect(
    await runCli(['init', dir], {
      env: { NIGEL_DATA: dir },
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(lines.join('\n')).toContain('Choose an unused path for NIGEL_DATA')
  expect(lines.join('\n')).not.toContain('$HOME')
})

test.each(['', '  '])('init explains blank NIGEL_DATA %j', async (value) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const lines: string[] = []
  expect(
    await runCli(['init', home.path], {
      env: { NIGEL_DATA: value },
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(lines.join('\n')).toContain('NIGEL_DATA is blank')
  expect(lines.join('\n')).not.toContain('occupies')
})

test('init never sends a follow-up command to a redacted path', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, 'a\u202eb')
  const lines: string[] = []
  expect(
    await runCli(['init', dir], {
      env: { HOME: home.path, NIGEL_DATA: '.' },
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    }),
  ).toBe(0)
  expect(lines.join('\n')).not.toContain('\u202e')
  expect(lines).toContain('  export NIGEL_DATA="$HOME/.nigel-data"')
  expect(lines.join('\n')).toContain('Change into the starter folder')
  expect(lines).toContain('  nigel test .')
  expect(lines).toContain('  nigel apply .')
})

test('rollback keeps an in-place save made before the first write returns', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const dir = join(home.path, 'starter')
  const project = join(dir, 'project.yaml')
  const stop = new AbortController()
  await using probe = await open(join(home.path, 'probe'), 'wx')
  const prototype: FileHandle = Object.getPrototypeOf(probe)
  const write = prototype.writeFile
  using _save = vi
    .spyOn(prototype, 'writeFile')
    .mockImplementationOnce(async function (this: FileHandle, data, options) {
      await write.call(this, data, options)
      const edited = String(data).replace('work:', 'mine:')
      writeFileSync(project, edited)
      stop.abort('SIGINT')
    })
  const io = { stdout: () => {}, stderr: () => {} }
  expect(await runCli(['init', dir], { ...io, signal: stop.signal })).toBe(130)
  expect(await runCli(['init', dir], io)).toBe(1)
  expect(await readFile(project, 'utf8')).toContain('mine:')
})

test.each([false, true])(
  'interrupted init rolls back only its own entries (concurrent save: %s)',
  async (concurrent) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
    const dir = home.path
    const stop = new AbortController()
    const check = stop.signal.throwIfAborted.bind(stop.signal)
    const saved = join(dir, 'agents', 'notes')
    using _interrupt = vi
      .spyOn(stop.signal, 'throwIfAborted')
      .mockImplementation(() => {
        if (
          !stop.signal.aborted &&
          existsSync(join(dir, 'agents', 'worker.md'))
        ) {
          if (concurrent) writeFileSync(saved, 'keep')
          stop.abort('SIGINT')
        }
        check()
      })
    const io = { stdout: () => {}, stderr: () => {} }
    expect(await runCli(['init', dir], { ...io, signal: stop.signal })).toBe(
      130,
    )
    if (concurrent) {
      expect(await readdir(dir)).toEqual(['agents'])
      expect(await readdir(join(dir, 'agents'))).toEqual(['notes'])
      expect(await runCli(['init', dir], io)).toBe(1)
    } else {
      expect(await readdir(dir)).toEqual([])
      expect(await runCli(['init', dir], io)).toBe(0)
    }
  },
)

test('interrupted setup does not create a starter or report success', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'starter-'))
  const lines: string[] = []
  const io = {
    signal: AbortSignal.abort('SIGTERM'),
    stdout: (line: string) => lines.push(line),
    stderr: (line: string) => expect.fail(line),
  }
  expect(await runCli(['init', home.path], io)).toBe(143)
  const stopped = { ...io, signal: AbortSignal.abort('SIGINT') }
  expect(await runCli(['doctor'], stopped)).toBe(130)
  expect(lines).toEqual([])
  expect(await runCli(['init', home.path, '--json'], io)).toBe(143)
  expect(await runCli(['doctor', '--json'], stopped)).toBe(130)
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { error: { code: 'interrupted', message: 'Init interrupted.' } },
    { error: { code: 'interrupted', message: 'Doctor interrupted.' } },
  ])
  expect(await readdir(home.path)).toEqual([])
})
