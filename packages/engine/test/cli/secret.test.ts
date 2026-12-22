import {
  chmod,
  type FileHandle,
  mkdir,
  mkdtempDisposable,
  open,
  readdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { runCli } from '../../src/cli/run.ts'
import { withFolder } from '../../src/local/folder.ts'
import { localSecrets, storeSecret } from '../../src/local/secrets.ts'

async function secret(
  data: string,
  args: string[],
  input: string | Buffer = '',
  signal?: AbortSignal,
) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['secret', ...args], {
    env: {
      NIGEL_URL: 'invalid',
      NIGEL_DATA: data,
      ONLY_ENV: 'example-fallback',
    },
    stdin: Readable.from([input]),
    ...(signal && { signal }),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  })
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

function set(data: string, input: string | Buffer, ...args: string[]) {
  return secret(data, ['set', ...args], input)
}

it('lists only stored names in order and counts code points for masking', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = join(root.path, 'data')
  expect(await secret(data, ['list', '--json'])).toEqual({
    code: 0,
    stdout: '{"secrets":[]}',
    stderr: '',
  })
  expect(await readdir(root.path)).toEqual([])
  await set(data, '🐳abcdef', 'apple')
  await set(data, '🐳abcdef\n', 'Z_2')
  await writeFile(join(data, 'secrets/.draft'), 'unfinished', { mode: 0o600 })
  expect(await secret(data, ['list'])).toEqual({
    code: 0,
    stdout: 'Z_2: masked\napple: not masked',
    stderr: '',
  })
  const result = await secret(data, ['list', '--json'])
  expect(result).toMatchObject({ code: 0, stderr: '' })
  expect(JSON.parse(result.stdout)).toEqual({
    secrets: [
      { name: 'Z_2', masked: true },
      { name: 'apple', masked: false },
    ],
  })
})

it('removes only the stored file and leaves the startup fallback available', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  const name = 'ONLY_ENV'
  const read = localSecrets(data, { ONLY_ENV: 'example-fallback' }).get(name)
  await set(data, 'example-stored', name)
  await set(data, 'another-value', 'OTHER')
  expect(await Effect.runPromise(read)).toBe('example-stored')
  expect((await secret(data, ['remove', 'only_env'])).code).toBe(1)
  const result = await secret(data, ['remove', name])
  expect(result).toMatchObject({ code: 0, stdout: 'removed ONLY_ENV' })
  expect(result.stderr).toContain('startup environment')
  expect(result.stderr).toContain('may no longer be masked')
  expect(result.stderr).toContain('Existing attempts')
  expect(result.stderr).toContain('Revoke')
  expect(result.stderr).not.toContain('example-')
  expect(await Effect.runPromise(read)).toBe('example-fallback')
  const missing = await secret(data, ['remove', name, '--json'])
  expect(missing).toMatchObject({ code: 1, stderr: '' })
  expect(JSON.parse(missing.stdout).error.code).toBe('not_stored')
  const last = await secret(data, ['remove', 'OTHER', '--json'])
  expect(last).toMatchObject({ code: 0, stderr: '' })
  expect(JSON.parse(last.stdout)).toEqual({
    removed: 'OTHER',
    warning: expect.stringContaining('startup environment'),
  })
  expect(await readdir(join(data, 'secrets'))).toEqual([])
})

it('prepares private local storage and replaces the exact value without disclosing it', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = join(root.path, 'data')
  const dir = join(data, 'secrets')
  const name = 'Example_1'
  const read = localSecrets(data, {}).get(name)
  const first = ' sample\n'
  const stored = await set(data, first, name, '--json')
  expect(stored.code).toBe(0)
  expect(JSON.parse(stored.stdout)).toEqual({ name, masked: true })
  expect(stored.stderr).toBe('')
  expect(await Effect.runPromise(read)).toBe(first)
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600)
  expect(await withFolder(data, async (folder) => folder.state)).toBe(
    'prepared',
  )
  const short = '🐳abcdef'
  const replaced = await set(data, short, name)
  expect(replaced.code).toBe(0)
  expect(replaced.stdout).toContain(name)
  expect(replaced.stderr).toContain('not masked')
  expect(replaced.stderr).toContain('may no longer be masked')
  expect(replaced.stderr).toContain('Existing attempts')
  expect(replaced.stderr).toContain('Revoke')
  expect(JSON.stringify(replaced)).not.toContain(short)
  expect(await Effect.runPromise(read)).toBe(short)
  expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600)
  expect(await readdir(dir)).toEqual([name])
  const restored = await set(data, first, name, '--json')
  expect(restored).toMatchObject({ code: 0, stderr: '' })
  expect(JSON.parse(restored.stdout)).toEqual({
    name,
    masked: true,
    warning: expect.stringContaining('may no longer be masked'),
  })
})

it('does not repair or remove an exposed file when inspecting stored secrets', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  await set(data, 'example-first', 'A')
  await set(data, 'example-second', 'B')
  const path = join(data, 'secrets/B')
  await chmod(path, 0o644)
  for (const args of [['list'], ['remove', 'B']]) {
    const result = await secret(data, args)
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).not.toContain('example-')
    expect((await stat(path)).mode & 0o777).toBe(0o644)
  }
})

it('does not report success before syncing the new directory and the published replacement', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  const dir = join(data, 'secrets')
  await using handle = await open(data, 'r')
  const prototype: FileHandle = Object.getPrototypeOf(handle)
  const sync = prototype.sync
  const rootId = (await handle.stat()).ino
  const failure = new Error('Cannot sync after publication')
  let stop: AbortController | undefined
  let created = false
  const published: (string | undefined)[] = []
  const read = localSecrets(data, {}).get('EXAMPLE')
  using _sync = vi.spyOn(prototype, 'sync').mockImplementation(async function (
    this: FileHandle,
  ) {
    const info = await this.stat()
    if (info.ino === rootId && (await readdir(data)).includes('secrets'))
      created = true
    if (
      info.isDirectory() &&
      info.ino !== rootId &&
      info.ino === (await stat(dir)).ino
    ) {
      published.push(await Effect.runPromise(read))
      stop?.abort('SIGTERM')
      if (published.length > 1) throw failure
    }
    await sync.call(this)
  })
  expect((await set(data, 'original-example', 'EXAMPLE')).code).toBe(0)
  expect.soft(created).toBe(true)
  expect.soft(published).toEqual(['original-example'])
  await expect(
    storeSecret(data, 'EXAMPLE', 'replacement-example'),
  ).rejects.toBe(failure)
  expect(published).toEqual(['original-example', 'replacement-example'])
  expect(await readdir(dir)).toEqual(['EXAMPLE'])
  const result = await set(data, 'last-example', 'EXAMPLE', '--json')
  expect(result.code).toBe(1)
  expect(JSON.stringify(result)).not.toContain('last-example')
  expect(await Effect.runPromise(read)).toBe('last-example')
  const removal = await secret(data, ['remove', 'EXAMPLE', '--json'])
  expect(removal).toMatchObject({ code: 1, stderr: '' })
  expect(JSON.parse(removal.stdout).error.code).toBe('write_failed')
  expect(published).toEqual([
    'original-example',
    'replacement-example',
    'last-example',
    undefined,
  ])
  expect(JSON.parse(removal.stdout).error.message).toContain(
    'startup environment',
  )
  expect(JSON.parse(result.stdout).error.message).toContain('Revoke')
  await writeFile(join(dir, 'EXAMPLE'), 'new-example', { mode: 0o600 })
  stop = new AbortController()
  const interrupted = await secret(
    data,
    ['remove', 'EXAMPLE', '--json'],
    '',
    stop.signal,
  )
  expect(interrupted.code).toBe(143)
  expect(await readdir(dir)).toEqual([])
  expect(JSON.parse(interrupted.stdout).error).toMatchObject({
    code: 'interrupted',
    message: expect.stringContaining('startup environment'),
  })
})

async function running(data: string, use: () => Promise<void>) {
  await withFolder(data, async (folder) => {
    await folder.begin()
    await mkdir(join(data, 'pg'))
    await writeFile(join(data, 'pg/PG_VERSION'), '18')
    await writeFile(join(data, 'db.json'), '{}')
    await writeFile(join(data, 'token'), 'test')
    await folder.finish()
    folder.running()
    await use()
  })
}

it('refuses competing changes before a running deployment publishes a secret', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  await set(data, 'other-example', 'OTHER')
  await running(data, async () => {
    await using handle = await open(data, 'r')
    const prototype: FileHandle = Object.getPrototypeOf(handle)
    const sync = prototype.sync
    let publishing = false
    const contenders: number[] = []
    using _sync = vi
      .spyOn(prototype, 'sync')
      .mockImplementation(async function (this: FileHandle) {
        if (!publishing && (await this.stat()).isFile()) {
          publishing = true
          contenders.push((await set(data, 'second-example', 'EXAMPLE')).code)
          contenders.push((await secret(data, ['remove', 'OTHER'])).code)
        }
        await sync.call(this)
      })
    expect((await set(data, 'first-example', 'EXAMPLE')).code).toBe(0)
    expect(contenders).toEqual([1, 1])
    expect((await set(data, 'second-example', 'EXAMPLE')).stderr).toContain(
      'Revoke',
    )
    expect((await secret(data, ['remove', 'OTHER'])).code).toBe(0)
  })
})

it('secures an empty folder and rotates a secret during local operation', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  await chmod(data, 0o755)
  const first = await set(data, 'first-example', 'EXAMPLE')
  expect(first.code).toBe(0)
  expect((await stat(data)).mode & 0o777).toBe(0o700)
  await running(data, async () => {
    const rotated = await set(data, 'second-example', 'EXAMPLE')
    expect(rotated.code).toBe(0)
    expect(JSON.stringify(rotated)).not.toContain('second-example')
    expect(await Effect.runPromise(localSecrets(data, {}).get('EXAMPLE'))).toBe(
      'second-example',
    )
    expect((await secret(data, ['list'])).stdout).toBe('EXAMPLE: masked')
    expect((await secret(data, ['remove', 'EXAMPLE'])).code).toBe(0)
    expect(await readdir(join(data, 'secrets'))).toEqual([])
  })
})

it.each(['/', '/.', 'conflicting', 'nonempty', 'unknown'])(
  'preserves the secret in an unsafe initialized folder: %s',
  async (fault) => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
    const data = join(root.path, 'data')
    const link = join(root.path, 'alias')
    await symlink(data, link)
    await set(data, 'original-example', 'EXAMPLE')
    await running(data, async () => {
      if (fault === 'conflicting') await mkdir(join(data, '.nigel-prepared'))
      if (fault === 'nonempty')
        await writeFile(join(data, '.nigel-initialized/extra'), '')
      if (fault === 'unknown') await writeFile(join(data, 'extra'), '')
      const path = fault.startsWith('/') ? link + fault : data
      const failed = await set(path, 'replacement-example', 'EXAMPLE', '--json')
      expect(failed.code).toBe(1)
      expect(JSON.stringify(failed)).not.toContain('replacement-example')
      expect((await secret(path, ['list'])).code).toBe(1)
      expect((await secret(path, ['remove', 'EXAMPLE'])).code).toBe(1)
      expect(
        await Effect.runPromise(localSecrets(data, {}).get('EXAMPLE')),
      ).toBe('original-example')
    })
  },
)

it('rejects unsafe input and linked destinations without printing the value', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'secret-'))
  const data = root.path
  const value = 'synthetic-example'
  for (const flags of [[], ['--json']]) {
    for (const args of [
      [],
      ['../NAME'],
      ['3BAD'],
      ['A-B'],
      ['NAME', value],
      ['NAME', `--value=${value}`],
    ]) {
      for (const command of ['set', 'remove']) {
        const result = await secret(data, [command, ...flags, ...args], value)
        expect(result.code).toBe(2)
        expect(JSON.stringify(result)).not.toContain(value)
        if (flags.length)
          expect(JSON.parse(result.stdout).error.code).toBe('usage')
      }
    }
    expect((await secret(data, ['list', ...flags, value])).code).toBe(2)
  }
  expect(await readdir(data)).toEqual([])
  const stored = await set(data, 'abcdefg', 'NAME', '--json')
  expect(JSON.parse(stored.stdout)).toMatchObject({
    name: 'NAME',
    masked: false,
    warning: expect.stringContaining('not masked'),
  })
  expect(JSON.stringify(stored)).not.toContain('abcdefg')
  await symlink('NAME', join(data, 'secrets', 'LINK'))
  for (const flags of [[], ['--json']]) {
    for (const input of [`${value}\0`, Buffer.from([0xff]), '']) {
      const failed = await set(data, input, 'NAME', ...flags)
      expect(failed.code).toBe(1)
      expect(JSON.stringify(failed)).not.toContain(value)
    }
    const linked = await set(data, value, 'LINK', ...flags)
    expect(linked.code).toBe(1)
    expect(JSON.stringify(linked)).not.toContain(value)
    if (flags.length)
      expect(JSON.parse(linked.stdout).error.code).toBe('write_failed')
    for (const args of [['list'], ['remove', 'LINK']]) {
      const result = await secret(data, [...args, ...flags])
      expect(result.code).toBe(1)
      expect(JSON.stringify(result)).not.toContain('abcdefg')
    }
  }
  expect(await Effect.runPromise(localSecrets(data, {}).get('NAME'))).toBe(
    'abcdefg',
  )
})
