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

async function set(data: string, input: string | Buffer, ...args: string[]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['secret', 'set', ...args], {
    env: { NIGEL_URL: 'invalid', NIGEL_DATA: data },
    stdin: Readable.from([input]),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  })
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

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
  expect(JSON.stringify(replaced)).not.toContain(short)
  expect(await Effect.runPromise(read)).toBe(short)
  expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600)
  expect(await readdir(dir)).toEqual([name])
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
      const result = await set(data, value, ...flags, ...args)
      expect(result.code).toBe(2)
      expect(JSON.stringify(result)).not.toContain(value)
      if (flags.length)
        expect(JSON.parse(result.stdout).error.code).toBe('usage')
    }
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
  }
  expect(await Effect.runPromise(localSecrets(data, {}).get('NAME'))).toBe(
    'abcdefg',
  )
})
