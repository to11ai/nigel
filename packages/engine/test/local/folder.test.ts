import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { withFolder } from '../../src/local/folder.ts'

async function fixture(cleanup: (fn: () => Promise<void>) => void) {
  const parent = await mkdtemp(join(tmpdir(), 'nigel-folder-'))
  cleanup(() => rm(parent, { recursive: true, force: true }))
  return join(parent, 'data')
}

async function complete(dir: string) {
  await mkdir(join(dir, 'pg'))
  await writeFile(join(dir, 'pg', 'PG_VERSION'), '18')
  await writeFile(join(dir, 'db.json'), 'credentials')
  await writeFile(join(dir, 'token'), 'saved')
}

const stateOf = (dir: string) => withFolder(dir, async (folder) => folder.state)

it.for([
  'outside',
  'third link',
  'other task',
  'invalid task',
  'two digests',
  'two temporary names',
  'invalid UUID',
  'invalid digest',
  'different inodes',
  'symbolic link',
])(
  'refuses a blob publication with %s before changing permissions',
  async (kind, { onTestFinished }) => {
    const dir = await fixture(onTestFinished)
    await mkdir(join(dir, '.nigel-initialized'), { recursive: true })
    await complete(dir)
    const root = join(dir, 'blobs')
    const task = join(
      root,
      kind === 'invalid task'
        ? 'tsk_invalid'
        : 'tsk_01m904g9m0fparxt416r4hcvva',
    )
    const other = join(root, 'tsk_01m904g9m0fparxt416r4hcvvb')
    await mkdir(task, { recursive: true })
    await mkdir(other)
    const uuid = 'a1234567-1234-4321-8123-123456789abc'
    const first = join(
      task,
      kind === 'two digests'
        ? 'a'.repeat(64)
        : kind === 'invalid UUID'
          ? uuid.replace('-4321-', '-5321-')
          : uuid,
    )
    const second = join(
      kind === 'other task' ? other : task,
      kind === 'two temporary names'
        ? uuid.replace(/^a/, 'b')
        : 'b'.repeat(kind === 'invalid digest' ? 63 : 64),
    )
    const outside = `${dir}-outside`
    await writeFile(first, 'saved')
    await chmod(first, 0o644)
    if (kind === 'symbolic link') await symlink(first, second)
    else if (kind === 'different inodes') {
      await writeFile(second, 'saved')
      await link(first, outside)
      await link(second, `${outside}-other`)
    } else {
      await link(first, kind === 'outside' ? outside : second)
      if (kind === 'third link') await link(first, outside)
    }
    await expect(stateOf(dir)).rejects.toThrow('Unsafe')
    expect(await mode(first)).toBe(0o644)
  },
)

it('only the winner changes the folder, through startup and operation', async ({
  onTestFinished,
}) => {
  const dir = await fixture(onTestFinished)
  const start = (home: string) => {
    const child = fork(new URL('./start.ts', import.meta.url), [dir], {
      execArgv: [],
      env: { HOME: home, TMPDIR: home },
    })
    const exit = once(child, 'exit')
    const result = Promise.race([
      once(child, 'message').then(([state]) => state),
      exit.then(() => 'exited'),
    ])
    return { child, exit, result }
  }
  for (const state of ['new', 'interrupted', 'initialized']) {
    const pair = [start(`${dir}-one`), start(`${dir}-two`)]
    try {
      const results = await Promise.all(pair.map((p) => p.result))
      expect([...results].sort()).toEqual([
        'Another local deployment is starting',
        state,
      ])
      const winner = pair[results.indexOf(state)]
      if (!winner) throw new Error('Neither start owns the folder')
      expect(await mode(join(userInfo().homedir, '.nigel-locks'))).toBe(0o700)
      const ready = once(winner.child, 'message')
      winner.child.send('run')
      expect((await ready)[0]).toBe('ready')
      await chmod(dir, 0o755)
      await expect(stateOf(dir)).rejects.toThrow('running')
      expect(await mode(dir)).toBe(0o755)
      if (state === 'new') winner.child.kill('SIGKILL')
      else winner.child.send('stop')
      expect(await winner.exit).toEqual(
        state === 'new' ? [null, 'SIGKILL'] : [0, null],
      )
    } finally {
      for (const p of pair)
        if (p.child.exitCode === null && p.child.signalCode === null)
          p.child.kill('SIGKILL')
      await Promise.all(pair.map((p) => p.exit))
    }
    if (state === 'new') continue
    if (state === 'interrupted')
      await withFolder(dir, async (folder) => {
        expect(folder.state).toBe('interrupted')
        await complete(dir)
        await folder.finish()
      })
    expect(await stateOf(dir)).toBe('initialized')
    expect(await readFile(join(dir, 'token'), 'utf8')).toBe('saved')
  }
})

async function mode(path: string) {
  return (await stat(path)).mode & 0o777
}

it('refuses a linked data folder even with a trailing slash', async ({
  onTestFinished,
}) => {
  const dir = await fixture(onTestFinished)
  const target = `${dir}-real`
  await mkdir(target)
  await chmod(target, 0o755)
  await symlink(target, dir)
  await expect(stateOf(`${dir}/`)).rejects.toThrow()
  expect(await mode(target)).toBe(0o755)
})

it('releases after a failed finish and never promotes an incomplete folder', async ({
  onTestFinished,
}) => {
  const dir = await fixture(onTestFinished)
  await expect(
    withFolder(dir, async (folder) => {
      await folder.begin()
      expect(await stateOf(`${dir}-second`)).toBe('new')
      await folder.finish()
    }),
  ).rejects.toThrow('Missing db.json')
  expect(await stateOf(dir)).toBe('interrupted')
})

it('keeps preparation private and resumes only after an explicit start', async ({
  onTestFinished,
}) => {
  const dir = await fixture(onTestFinished)
  expect(await stateOf(dir)).toBe('new')
  expect(await readdir(dir)).toEqual([])
  await mkdir(join(dir, '.nigel-prepared'))
  const secrets = join(dir, 'secrets')
  await mkdir(secrets)
  const secret = join(secrets, 'KEY')
  const settings = join(dir, 'settings.json')
  await writeFile(secret, 'saved')
  await writeFile(settings, '{}')
  await chmod(dir, 0o755)
  await chmod(secret, 0o644)
  await withFolder(dir, async (folder) => {
    expect(folder.state).toBe('prepared')
    expect(
      await Promise.all([dir, secrets, secret, settings].map(mode)),
    ).toEqual([0o700, 0o700, 0o600, 0o600])
    await folder.begin()
  })
  expect(await stateOf(dir)).toBe('interrupted')
  expect(await readFile(secret, 'utf8')).toBe('saved')
  expect(await readFile(settings, 'utf8')).toBe('{}')
})

it.for([
  'unknown',
  'two markers',
  'incomplete',
  'foreign',
  'secret link',
  'blob link',
  'unknown blob',
  'db link',
  'nested link',
  'hard link',
  'partial cluster',
])(
  'refuses %s before changing permissions',
  async (kind, { onTestFinished }) => {
    const dir = await fixture(onTestFinished)
    await mkdir(dir)
    await chmod(dir, 0o755)
    const outside = join(dir, '..', 'other')
    await writeFile(outside, 'saved', { mode: 0o644 })
    if (kind === 'foreign') {
      await expect(stateOf('/')).rejects.toThrow('own')
      return
    }
    if (kind !== 'unknown')
      await mkdir(
        join(
          dir,
          kind === 'partial cluster'
            ? '.nigel-initializing'
            : '.nigel-initialized',
        ),
      )
    if (kind === 'two markers') await mkdir(join(dir, '.nigel-prepared'))
    if (kind === 'unknown') await writeFile(join(dir, 'settings.json'), '{}')
    else if (kind === 'partial cluster') {
      await mkdir(join(dir, 'pg'))
      await writeFile(join(dir, 'db.json'), 'saved')
    } else {
      await complete(dir)
      if (kind === 'incomplete') await rm(join(dir, 'token'))
      if (kind === 'secret link') {
        await mkdir(join(dir, 'secrets'))
        await symlink(outside, join(dir, 'secrets', 'KEY'))
      }
      if (kind === 'nested link')
        await symlink(outside, join(dir, 'pg', 'base'))
      if (kind === 'blob link' || kind === 'unknown blob') {
        const task = join(dir, 'blobs', 'tsk_01m904g9m0fparxt416r4hcvvb')
        await mkdir(task, { recursive: true })
        if (kind === 'blob link')
          await symlink(outside, join(task, 'a'.repeat(64)))
        else await writeFile(join(task, 'unknown'), 'saved')
      }
      if (kind === 'db link' || kind === 'hard link') {
        const db = join(dir, 'db.json')
        await rm(db)
        await (kind === 'db link' ? symlink : link)(outside, db)
      }
    }
    const before = await readdir(dir)
    await expect(stateOf(dir)).rejects.toThrow()
    expect(await readdir(dir)).toEqual(before)
    expect(await mode(dir)).toBe(0o755)
    expect(await mode(outside)).toBe(0o644)
    expect(await readFile(outside, 'utf8')).toBe('saved')
  },
)
