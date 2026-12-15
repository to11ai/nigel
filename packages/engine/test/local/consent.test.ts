import {
  cp,
  mkdir,
  mkdtempDisposable,
  readdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { vi } from 'vitest'
import { parse, parseUp } from '../../src/cli/commands.ts'
import type { CliIo } from '../../src/cli/run.ts'
import { withLocalStart } from '../../src/local/consent.ts'

const quiet: CliIo = { stdout: () => {}, stderr: () => {} }
const local = { username: 'alice', uid: 1001, machine: 'first' }

it('refuses root before prompting or touching a folder', async () => {
  using _uid = vi.spyOn(process, 'getuid').mockReturnValue(0)
  await expect(
    withLocalStart(parseUp(['up']), quiet, async () => {}),
  ).rejects.toThrow(/root.*another user/)
})

it('requires fresh consent for another account, machine or unknown context', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'nigel-up-'))
  const data = join(home.path, 'data')
  const run = (context: typeof local | undefined, ...args: string[]) =>
    withLocalStart(
      parseUp(['up', '--data', data, ...args]),
      quiet,
      async () => {},
      async () => context,
    )
  await run(local, '--trusted-local')
  await run(local, '--json')
  await unlink(join(data, 'trusted_local.id'))
  await expect(run(local)).rejects.toThrow('--trusted-local')
  await run(local, '--trusted-local')
  for (const changed of [
    { ...local, username: 'bob' },
    { ...local, uid: 1002 },
    { ...local, machine: 'second' },
    undefined,
  ])
    await expect(run(changed)).rejects.toThrow('--trusted-local')
  await run(undefined, '--trusted-local')
  await expect(run(undefined)).rejects.toThrow('--trusted-local')
  await expect(run(local)).rejects.toThrow('--trusted-local')
  await run(local, '--trusted-local')
  await writeFile(join(data, 'trusted_local'), 'corrupt')
  await expect(run(local)).rejects.toThrow('--trusted-local')
})

it('keeps consent through a later failure but never transfers it to a copy', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'nigel-up-'))
  const data = join(home.path, 'data')
  const copy = join(home.path, 'copy')
  const up = parseUp(['up', '--data', data])
  const context = async () => local
  await mkdir(join(data, '.nigel-prepared'), { recursive: true })
  const yes = { ...quiet, tty: true, readLine: async () => 'yes' }
  for (const io of [
    quiet,
    { ...yes, tty: false },
    { ...yes, ci: true },
    { ...quiet, tty: true },
  ])
    await expect(
      withLocalStart(up, io, async () => {}, context),
    ).rejects.toThrow('--trusted-local')
  await expect(
    withLocalStart(
      parseUp(['--json', 'up', '--data', data]),
      yes,
      async () => {},
      context,
    ),
  ).rejects.toThrow('--trusted-local')
  expect(await readdir(data)).toEqual(['.nigel-prepared'])
  await expect(
    withLocalStart(
      up,
      yes,
      async () => {
        await writeFile(join(data, 'token'), 'example')
        throw new Error('later failure')
      },
      context,
    ),
  ).rejects.toThrow('later failure')
  await withLocalStart(
    up,
    quiet,
    async (_, folder) => {
      expect(folder.state).toBe('interrupted')
      await expect(
        withLocalStart(up, quiet, async () => {}, context),
      ).rejects.toThrow('starting')
    },
    context,
  )
  await cp(data, copy, { recursive: true })
  await expect(
    withLocalStart(
      parseUp(['up', '--data', copy]),
      quiet,
      async () => {},
      context,
    ),
  ).rejects.toThrow('--trusted-local')
})

it('checks configuration before touching data and shares the selected capacity', async () => {
  expect(parseUp(['--data', 'up', '--trusted-local']).error).toContain('--data')
  await using home = await mkdtempDisposable(join(tmpdir(), 'nigel-home-'))
  const data = join(home.path, 'chosen')
  const other = join(home.path, 'other')
  const up = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    withLocalStart(
      parseUp(['up', '--trusted-local', ...args]),
      { ...quiet, env, dataDir: () => join(home.path, '.nigel') },
      async (options) => options,
    )
  for (const name of ['NIGEL_DATABASE_URL', 'NIGEL_DATABASE_OWNER_URL']) {
    await expect(up([], { [name]: 'private-address' })).rejects.toThrow(name)
    await expect(up([], { [name]: 'private-address' })).rejects.not.toThrow(
      'private-address',
    )
    await expect(up([], { [name]: '' })).rejects.toThrow(name)
  }
  for (const args of [
    ['--port', '0'],
    ['--port', '65536'],
    ['--runs', '0'],
    ['--runs', '1.5'],
    ['--runs', '9007199254740992'],
    ['--data', ''],
    ['--port', '5', '--port', '6'],
  ])
    await expect(up(args)).rejects.toThrow(args[0])
  expect(await readdir(home.path)).toEqual([])
  expect(
    await up(['--data', data, '--port', '65535', '--runs', '7'], {
      NIGEL_DATA: other,
    }),
  ).toMatchObject({ data, port: 65535, capacity: 7 })
  expect(await up([], { NIGEL_DATA: other })).toMatchObject({ data: other })
  expect(await up([], { NIGEL_TEST_DATABASE_URL: 'ignored' })).toMatchObject({
    data: join(home.path, '.nigel'),
    port: 4646,
    capacity: 4,
  })
})

it('keeps up internal and defaults to no before creating a deployment', async () => {
  expect(parse(['up']).error).toMatch(/Unknown command/)
  await using parent = await mkdtempDisposable(join(tmpdir(), 'nigel-up-'))
  const data = join(parent.path, 'data')
  const lines: string[] = []
  const io = {
    ...quiet,
    tty: true,
    stdout: (line: string) => lines.push(line),
    readLine: async () => '',
  }
  await expect(
    withLocalStart(parseUp(['up', '--data', data]), io, async () => {}),
  ).rejects.toThrow(/declined/i)
  expect(await readdir(parent.path)).toEqual([])
  const warning = lines.join('\n')
  for (const part of [
    'all projects',
    'OS user',
    'files',
    'credentials',
    'named environment',
    'detached',
    'crash',
    'y/N',
  ])
    expect(warning.toLowerCase()).toContain(part.toLowerCase())
})
