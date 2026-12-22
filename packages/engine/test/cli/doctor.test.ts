import {
  chmod,
  mkdir,
  mkdtempDisposable,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { expect, test } from 'vitest'
import { runCli } from '../../src/cli/run.ts'

const sound = {
  node: '24.12.0',
  root: false,
  databaseUrls: false,
  platform: 'linux-x64',
  embeddedPostgres: true,
  dataDir: { path: '/home/alice/.nigel', state: 'absent' },
  sh: true,
  claudeProblem: undefined,
} as const

test('doctor checks the Node boundary without a client or credentials', async () => {
  const lines: string[] = []
  const io = {
    machine: async () => sound,
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => lines.push(s),
  }
  expect(await runCli(['doctor'], io)).toBe(0)
  expect(lines.splice(0)).toEqual([
    'ok: Node.js 24.12.0',
    'ok: the embedded Postgres for linux-x64',
    'ok: the data folder /home/alice/.nigel (nigel up creates it)',
    'ok: sh',
    'ok: the harness claude-code',
    'not checked: model credentials, remembered consent or service readiness. nigel doctor sends no model request. Unattended nigel up requires --trusted-local unless consent is remembered. All projects run as your OS user.',
    'nothing is missing',
  ])
  expect(
    await runCli(['doctor', '--json'], {
      ...io,
      machine: async () => ({ ...sound, node: '24.11.0' }),
    }),
  ).toBe(1)
  expect(JSON.parse(lines.join(''))).toMatchObject({
    ok: false,
    checks: [
      {
        name: 'node',
        ok: false,
        message: 'Node.js 24.12 or later. This is 24.11.0.',
      },
      { ok: true },
      { ok: true },
      { ok: true },
      { ok: true },
    ],
    not_checked: expect.stringContaining('model credential'),
  })
  expect(await runCli(['doctor', 'extra'], io)).toBe(2)
})

test('offline checks distinguish an optional harness from service readiness', async () => {
  const lines: string[] = []
  const result = await runCli(['doctor', '--json'], {
    machine: async () => ({ ...sound, claudeProblem: 'Missing installation.' }),
    stdout: (line) => lines.push(line),
    stderr: (line) => expect.fail(line),
  })
  expect(result).toBe(1)
  const report = JSON.parse(lines.join(''))
  expect(report).not.toHaveProperty('status')
  expect(report.checks[4]).toEqual({
    name: 'harness claude-code',
    ok: false,
    message: expect.stringMatching(/Missing installation.*optional.*starter/),
  })
  expect(report.not_checked).toMatch(
    /service readiness.*--trusted-local.*OS user/,
  )
})

test('doctor keeps each diagnostic on one line and preserves the JSON path', async () => {
  const path = '/home/alice/data\nmissing:\tsynthetic'
  const lines: string[] = []
  const io = {
    machine: async () => ({ ...sound, dataDir: { ...sound.dataDir, path } }),
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => lines.push(s),
  }
  expect(await runCli(['doctor'], io)).toBe(0)
  expect(lines[2]).toBe(
    'ok: the data folder /home/alice/data missing: synthetic (nigel up creates it)',
  )
  lines.length = 0
  expect(await runCli(['doctor', '--json'], io)).toBe(0)
  expect(JSON.parse(lines.join('')).checks[2].message).toContain(path)
})

test('doctor reports local faults without touching data or printing configuration values', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'doctor-'))
  const path = join(home.path, 'data')
  const lines: string[] = []
  const io = {
    env: {
      NIGEL_DATA: path,
      NIGEL_DATABASE_URL: 'private-value',
      NIGEL_DATABASE_OWNER_URL: '',
      PATH: home.path,
    },
    stdout: (s: string) => lines.push(s),
    stderr: (s: string) => lines.push(s),
  }
  async function inspect(env: NodeJS.ProcessEnv = io.env) {
    expect(await runCli(['doctor', '--json'], { ...io, env })).toBe(1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('private-value')
    return JSON.parse(lines.splice(0).join('')).checks
  }
  expect(await inspect()).toMatchObject([
    { ok: true },
    { ok: false, message: expect.stringContaining('Unset') },
    { ok: true, message: expect.stringContaining('creates it') },
    { ok: false },
    { name: 'harness claude-code' },
  ])
  expect((await inspect({ ...io.env, PATH: '' }))[3].ok).toBe(false)
  expect((await inspect({ ...io.env, PATH: undefined }))[3].ok).toBe(true)
  const shell = join(home.path, 'sh')
  await writeFile(shell, '', { mode: 0o700 })
  expect((await inspect())[3].ok).toBe(true)
  expect((await inspect({ ...io.env, PATH: `${shell}/..` }))[3].ok).toBe(false)
  const local = relative(process.cwd(), home.path)
  expect((await inspect({ ...io.env, PATH: local }))[3].ok).toBe(false)
  await mkdir(path)
  await chmod(path, 0o755)
  expect((await inspect())[2].ok).toBe(false)
  expect((await stat(path)).mode & 0o777).toBe(0o755)
  await chmod(path, 0o600)
  expect((await inspect())[2].ok).toBe(false)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  await chmod(path, 0o700)
  expect((await inspect())[2].ok).toBe(true)
  io.env.NIGEL_DATA = join(path, 'file')
  await writeFile(io.env.NIGEL_DATA, '')
  expect((await inspect())[2]).toMatchObject({
    ok: false,
    message: `a folder at ${io.env.NIGEL_DATA}. A file is in its place.`,
  })
  io.env.NIGEL_DATA = join(home.path, 'link')
  await symlink(path, io.env.NIGEL_DATA)
  expect((await inspect())[2]).toMatchObject({
    ok: false,
    message: `a folder at ${io.env.NIGEL_DATA}. A link is in its place.`,
  })
})

test('doctor opens no connection', async () => {
  const source = await readFile(
    join(import.meta.dirname, '../../src/cli/doctor.ts'),
    'utf8',
  )
  expect(source).not.toMatch(/node:(?:https?|net)|\bfetch\s*\(/u)
})
