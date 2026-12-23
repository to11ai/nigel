// Tests of the test server itself: what a run leaves behind and what it shows.

import { ChildProcess, spawn, spawnSync } from 'node:child_process'
import { constants, existsSync, promises } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeDeadFolders, serverDirectory, startServer } from './database.ts'

let directory: string
let servers: ChildProcess[]
let nestedRun: Promise<ChildRun> | undefined

beforeEach(async () => {
  directory = await fixtureDirectory()
  servers = []
  nestedRun = undefined
})

async function tearDown(run: Promise<ChildRun> | undefined) {
  const parent = directory
  for (const server of servers) server.kill('SIGKILL')
  // Why first: deleting the parent would also delete a live server's data.
  await cleanUp(await run)
  await rm(parent, { recursive: true, force: true })
}

// Why: the default hook timeout would expire during the ten-second shutdown wait.
afterEach(() => tearDown(nestedRun), 20_000)

/**
 * A folder as a run and its server leave it: its name holds the process id of
 * the run, and the first line of postmaster.pid that of the server.
 */
async function folder(name: string, options: { server?: number } = {}) {
  const path = join(directory, name)
  await mkdir(path)
  if (options.server !== undefined) {
    await writeFile(
      join(path, 'postmaster.pid'),
      `${options.server}\n${path}\n`,
    )
  }
  return path
}

/** The id of a process that has ended. */
function deadPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  assert.isDefined(pid)
  return pid
}

/**
 * A process in place of a server in `folder`. Its command line names the
 * folder, and on SIGINT it removes postmaster.pid and ends, as a server does.
 */
async function fakeServer(folder: string): Promise<ChildProcess> {
  const pidFile = join(folder, 'postmaster.pid')
  const server = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGINT', () => {
        require('node:fs').rmSync(${JSON.stringify(pidFile)})
        process.exit(0)
      })
      setInterval(() => {}, 60_000)
      process.stdout.write('ready')`,
      '--',
      '-D',
      folder,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  servers.push(server)
  await new Promise((resolve) => server.stdout?.once('data', resolve))
  assert.isDefined(server.pid)
  await writeFile(pidFile, `${server.pid}\n${folder}\n`)
  return server
}

describe('before a run starts a server', () => {
  it('uses memory only for default CI storage with at least 2 GiB available', async () => {
    const memory = await folder('memory')
    const space = await promises.statfs(memory)
    const boundary = { ...space, bsize: 4096, bavail: 524288 }
    // Keep the sweep away from real runs in the shared temporary folder.
    const list = vi.spyOn(promises, 'readdir').mockResolvedValue([])
    const capacity = vi.spyOn(promises, 'statfs').mockResolvedValue(boundary)
    const access = vi.spyOn(promises, 'access')
    syncBuiltinESMExports()
    try {
      vi.stubEnv('CI', 'true')
      assert.equal(await serverDirectory('/tmp', memory), memory)
      expect(access).toHaveBeenCalledWith(
        memory,
        constants.R_OK | constants.W_OK | constants.X_OK,
      )
      expect(capacity).toHaveBeenCalledWith(memory)
      capacity.mockResolvedValueOnce({ ...boundary, bavail: 524287 })
      assert.equal(await serverDirectory('/tmp', memory), '/tmp')
      capacity.mockRejectedValueOnce(new Error('unknown capacity'))
      assert.equal(await serverDirectory('/tmp', memory), '/tmp')
      access.mockRejectedValueOnce(new Error('permission denied'))
      assert.equal(await serverDirectory('/tmp', memory), '/tmp')
      assert.equal(await serverDirectory(directory, memory), directory)
      vi.stubEnv('CI', 'false')
      assert.equal(await serverDirectory('/tmp', memory), '/tmp')
    } finally {
      vi.unstubAllEnvs()
      list.mockRestore()
      capacity.mockRestore()
      access.mockRestore()
      syncBuiltinESMExports()
    }
  })

  it('removes the folders of runs that have ended', async () => {
    const run = deadPid()
    await folder(`nigel-test-${run}-dead-server`, { server: deadPid() })
    await folder(`nigel-test-${run}-dead-server-in-initdb`, {
      server: -deadPid(),
    })
    await folder(`nigel-test-${run}-no-server`)
    // A process that took the id of a killed server, here this one.
    await folder(`nigel-test-${run}-server-id-reused`, { server: process.pid })
    await folder(`nigel-test-${process.pid}-no-server`)
    await folder('nigel-test-no-run', { server: deadPid() })
    await folder('other-dead-server', { server: deadPid() })

    await removeDeadFolders(directory)

    assert.deepStrictEqual((await readdir(directory)).sort(), [
      // The run lives and may be about to start its server.
      `nigel-test-${process.pid}-no-server`,
      // Not a folder of a test run.
      'nigel-test-no-run',
      'other-dead-server',
    ])
  })

  it('stops the server of a run that has ended and removes its folder', async () => {
    const path = await folder(`nigel-test-${deadPid()}-running-server`)
    const server = await fakeServer(path)
    const memory = await folder('memory')
    const abandoned = join(memory, `nigel-test-${deadPid()}-running-server`)
    await mkdir(abandoned)
    const other = await fakeServer(abandoned)

    // Either location can hold a killed run, even when the next run uses the other.
    await serverDirectory(directory, memory)

    assert.isTrue(await hasEnded(server.pid ?? 0, 5000), 'the server runs')
    assert.isTrue(await hasEnded(other.pid ?? 0, 5000), 'the other server runs')
    assert.deepStrictEqual(await readdir(memory), [])
    assert.deepStrictEqual(await readdir(directory), ['memory'])
  })

  it('skips a folder that it cannot remove and goes on', async () => {
    // Another user's folder in the shared temporary folder is such a folder.
    const stuck = await folder(`nigel-test-${deadPid()}-cannot-remove`)
    await mkdir(join(stuck, 'locked'))
    await writeFile(join(stuck, 'locked', 'file'), '')
    await chmod(join(stuck, 'locked'), 0o500)
    await folder(`nigel-test-${deadPid()}-no-server`)
    try {
      await removeDeadFolders(directory)
      assert.deepStrictEqual(await readdir(directory), [
        `nigel-test-${stuck.split('nigel-test-')[1]}`,
      ])
    } finally {
      await chmod(join(stuck, 'locked'), 0o700)
    }
  })

  it('stops the server of a run whose id a later process took', async () => {
    const later = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 60_000)'],
      {
        stdio: 'ignore',
      },
    )
    servers.push(later)
    assert.isDefined(later.pid)
    const path = await folder(`nigel-test-${later.pid}-id-taken`)
    const server = await fakeServer(path)
    // The folder is older than the process that has the id of its run now.
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(path, hourAgo, hourAgo)

    await removeDeadFolders(directory)

    assert.isTrue(await hasEnded(server.pid ?? 0, 5000), 'the server runs')
    assert.deepStrictEqual(await readdir(directory), [])
  })

  it('leaves a server whose folder only begins with the name of another', async () => {
    // The folder of a run that lives, with its server.
    const live = await folder(`nigel-test-${process.pid}-abcXYZ`)
    const server = await fakeServer(live)
    // A folder that another user made: the name of the first begins with its
    // name, it names that server, and it is older than the run.
    const planted = await folder(`nigel-test-${process.pid}-abc`, {
      server: server.pid,
    })
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(planted, hourAgo, hourAgo)

    await removeDeadFolders(directory)

    assert.isTrue(isRunning(server.pid ?? 0), 'the server has ended')
    assert.deepStrictEqual(await readdir(directory), [
      live.slice(directory.length + 1),
    ])
  }, 20_000)

  it('leaves a folder whose server it cannot tell without ps', async () => {
    const path = await folder(`nigel-test-${deadPid()}-no-ps`)
    const server = await fakeServer(path)
    const searchPath = process.env.PATH
    process.env.PATH = ''
    try {
      await removeDeadFolders(directory)
    } finally {
      process.env.PATH = searchPath
    }
    assert.isTrue(isRunning(server.pid ?? 0), 'the server has ended')
    assert.deepStrictEqual(await readdir(directory), [
      path.slice(directory.length + 1),
    ])
  })

  it('leaves the server and the folder of a run that lives', async () => {
    const path = await folder(`nigel-test-${process.pid}-running-server`)
    const server = await fakeServer(path)

    await removeDeadFolders(directory)

    assert.isTrue(isRunning(server.pid ?? 0), 'the server has ended')
    assert.deepStrictEqual(await readdir(directory), [
      `nigel-test-${process.pid}-running-server`,
    ])
  })
})

describe('a server that does not start', () => {
  it('fails with its log and leaves no folder', async () => {
    // A port that another program holds.
    const taken = createServer()
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const { port } = taken.address() as AddressInfo
    try {
      const error = await startServer({ directory, port }).then(
        () => assert.fail('the server started on a port that is taken'),
        (error: unknown) => error,
      )
      assert.instanceOf(error, Error)
      // The words of PostgreSQL in its log.
      assert.include(error.message, 'could not bind IPv4 address')
      assert.deepStrictEqual(await readdir(directory), [])
    } finally {
      taken.close()
    }
  }, 60_000)
})

describe('a server that has ended on its own', () => {
  it('is stopped without a wait for its end, and its folder is removed', async () => {
    const server = await startServer({ directory })
    const [name = ''] = await readdir(directory)
    const pidFile = join(directory, name, 'postmaster.pid')
    const pid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    // A fast shutdown that the code which started the server did not ask for.
    process.kill(pid, 'SIGINT')
    assert.isTrue(await hasEnded(pid, 10_000), 'the server did not end')

    const stopped = await Promise.race([
      server.stop().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(resolve, 5000, false)),
    ])
    assert.isTrue(stopped, 'the stop waited for a server that has ended')
    assert.deepStrictEqual(await readdir(directory), [])
  }, 60_000)
})

// A run in a child process starts the server as the database project does,
// prints where the server is, and waits to be interrupted.
const packageRoot = join(import.meta.dirname, '..', '..')
const vitest = join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs')
const runConfig = join(
  import.meta.dirname,
  'interrupted-run',
  'vitest.config.ts',
)

interface ChildRun {
  readonly child: ChildProcess
  readonly server: { readonly pid: number; readonly folder: string }
  readonly ended: Promise<void>
  output(): string
}

async function startRun(env: Record<string, string> = {}): Promise<ChildRun> {
  const child = spawn(
    process.execPath,
    [vitest, 'run', '--config', runConfig],
    {
      cwd: packageRoot,
      // Its own process group, so that a signal can reach the whole run, as
      // Ctrl-C in a terminal does.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        // Why: the nested run shares its parent's view of process IDs.
        TMPDIR: process.env.TMPDIR,
        NIGEL_TEST_PRIVATE_TMPDIR: process.env.NIGEL_TEST_PRIVATE_TMPDIR,
        ...env,
      },
    },
  )
  let output = ''
  const ended = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  )
  const server = await new Promise<ChildRun['server']>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const line = /^server (.*)$/m.exec(output)?.[1]
      if (line !== undefined) resolve(JSON.parse(line))
    }
    child.stdout?.on('data', read)
    child.stderr?.on('data', read)
    void ended.then(() =>
      reject(
        new Error(`the run ended before it printed its server\n${output}`),
      ),
    )
  })
  return { child, server, ended, output: () => output }
}

function signalIfPresent(
  pid: number,
  signal: 0 | 'SIGINT' | 'SIGKILL',
): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function isRunning(pid: number): boolean {
  return signalIfPresent(pid, 0)
}

/** Waits up to `ms` for the process to end. */
async function hasEnded(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (isRunning(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !isRunning(pid)
}

/** Stops what a run that failed its test left behind. */
async function cleanUp(run: ChildRun | undefined): Promise<void> {
  if (run === undefined) return
  let stopped = true
  if (isRunning(run.server.pid) && signalIfPresent(run.server.pid, 'SIGINT')) {
    stopped = await hasEnded(run.server.pid, 10_000)
  }
  // What is left of its process group, such as the workers of a run whose
  // own process alone was killed.
  if (run.child.pid !== undefined) {
    signalIfPresent(-run.child.pid, 'SIGKILL')
  }
  if (!stopped)
    throw new Error(
      `Server ${run.server.pid} still runs after the shutdown wait`,
    )
  await rm(run.server.folder, { recursive: true, force: true })
}

describe('cleanup after an interrupted run', () => {
  function run(): ChildRun {
    return {
      child: Object.assign(new ChildProcess(), { pid: 123 }),
      server: { pid: 456, folder: directory },
      ended: Promise.resolve(),
      output: () => '',
    }
  }

  it('cleans up the group and folder when the server exits between probe and SIGINT', async () => {
    using kill = vi.spyOn(process, 'kill').mockImplementation((_, signal) => {
      if (signal === 'SIGINT')
        throw Object.assign(new Error(), { code: 'ESRCH' })
      return true
    })

    await cleanUp(run())

    assert.deepStrictEqual(kill.mock.calls, [
      [456, 0],
      [456, 'SIGINT'],
      [-123, 'SIGKILL'],
    ])
    assert.isFalse(existsSync(directory))
  })

  it('removes the folder when the server and group are already gone', async () => {
    using kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error(), { code: 'ESRCH' })
    })
    await cleanUp(run())
    assert.deepStrictEqual(kill.mock.calls, [
      [456, 0],
      [-123, 'SIGKILL'],
    ])
    assert.isFalse(existsSync(directory))
  })

  it('waits for a live server to exit before removing its folder', async () => {
    let interrupted = false
    using kill = vi.spyOn(process, 'kill').mockImplementation((_, signal) => {
      if (signal === 'SIGINT') interrupted = true
      if (interrupted && signal === 0)
        throw Object.assign(new Error(), { code: 'ESRCH' })
      return true
    })
    await cleanUp(run())
    assert.isTrue(interrupted)
    assert.isTrue(kill.mock.calls.slice(2).some(([, signal]) => signal === 0))
    assert.isFalse(existsSync(directory))
  })

  it('cleans up a server that reports ready after teardown starts', async () => {
    const startup = Promise.withResolvers<ChildRun>()
    const nested = await folder('server')
    using kill = vi.spyOn(process, 'kill').mockImplementation((_, signal) => {
      if (signal === 'SIGINT')
        throw Object.assign(new Error(), { code: 'ESRCH' })
      return true
    })
    const finished = tearDown(startup.promise)
    startup.resolve({ ...run(), server: { pid: 456, folder: nested } })
    await finished
    assert.deepStrictEqual(kill.mock.calls, [
      [456, 0],
      [456, 'SIGINT'],
      [-123, 'SIGKILL'],
    ])
    assert.isFalse(existsSync(directory))
  })

  it('only removes the directory owned when teardown starts', async () => {
    const original = directory
    const next = await fixtureDirectory()
    try {
      const finished = tearDown(undefined)
      directory = next
      await finished
      assert.isTrue(existsSync(next))
      assert.isFalse(existsSync(original))
    } finally {
      directory = original
      await rm(next, { recursive: true, force: true })
    }
  })

  it('does not delete the parent of a server it cannot stop', async () => {
    const nested = await folder('server')
    const error = Object.assign(new Error(), { code: 'EPERM' })
    using _kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw error
    })
    const child = { ...run(), server: { pid: 456, folder: nested } }
    await expect(tearDown(Promise.resolve(child))).rejects.toBe(error)
    assert.isTrue(existsSync(nested))
  })

  it('keeps the folder if the server outlives the shutdown wait', async () => {
    using _kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    vi.useFakeTimers()
    try {
      const stopped = expect(cleanUp(run())).rejects.toThrow('still runs')
      await vi.advanceTimersByTimeAsync(10_000)
      await stopped
      assert.isTrue(existsSync(directory))
    } finally {
      vi.useRealTimers()
    }
  })

  describe.each(['EPERM', 'EINVAL'])('%s', (code) => {
    it.each([0, 'SIGINT', 'SIGKILL'])(
      'propagates the error from signal %s and keeps the folder',
      async (failed) => {
        const error = Object.assign(new Error(), { code })
        using _kill = vi
          .spyOn(process, 'kill')
          .mockImplementation((_, signal) => {
            if (signal === failed) throw error
            if (failed === 'SIGKILL')
              throw Object.assign(new Error(), { code: 'ESRCH' })
            return true
          })
        await expect(cleanUp(run())).rejects.toBe(error)
        assert.isTrue(existsSync(directory))
      },
    )
  })
})

const serverIsReady = 'database system is ready to accept connections'

describe('a run that is interrupted', () => {
  it.each([
    {
      how: 'Ctrl-C (SIGINT to its process group)',
      interrupt: (child: ChildProcess) =>
        process.kill(-(child.pid ?? 0), 'SIGINT'),
    },
    {
      how: 'SIGTERM',
      interrupt: (child: ChildProcess) => child.kill('SIGTERM'),
    },
    {
      how: 'its process exiting before the teardown',
      env: { EXIT_BEFORE_TEARDOWN: '1' },
      interrupt: () => {},
    },
  ])(
    'by $how stops its server and removes its folder',
    async ({ env, interrupt }) => {
      let run: ChildRun | undefined
      try {
        run = await startRun(env)
        interrupt(run.child)
        await run.ended
        assert.isTrue(
          await hasEnded(run.server.pid, 5000),
          `the server still runs\n${run.output()}`,
        )
        assert.isFalse(
          existsSync(run.server.folder),
          `the folder is still there\n${run.output()}`,
        )
        // The log of a server that started stays out of the output.
        assert.notInclude(run.output(), serverIsReady)
      } finally {
        await cleanUp(run)
      }
    },
    60_000,
  )
})

describe('a run that is killed with SIGKILL', () => {
  beforeEach(() => {
    vi.stubEnv('NIGEL_TEST_PRIVATE_TMPDIR', '1')
    vi.stubEnv('TMPDIR', directory)
    return () => {
      vi.unstubAllEnvs()
    }
  })

  it('leaves its server, which the sweep of the next run stops and removes', async ({
    signal,
  }) => {
    const parent = directory
    const hidden = await folder(`nigel-test-${deadPid()}-host`)
    nestedRun = startRun()
    const run = await nestedRun
    signal.throwIfAborted()
    // Kill only Vitest. A group signal would kill its server too.
    const killed = new Promise((resolve) => run.child.once('exit', resolve))
    run.child.kill('SIGKILL')
    await killed
    signal.throwIfAborted()
    assert.isTrue(existsSync(hidden), 'the nested run swept private storage')
    assert.isTrue(isRunning(run.server.pid), 'the server has ended')
    assert.isTrue(existsSync(run.server.folder), 'the folder is gone')

    await removeDeadFolders(parent)

    assert.isTrue(
      await hasEnded(run.server.pid, 5000),
      `the server still runs\n${run.output()}`,
    )
    assert.isFalse(
      existsSync(run.server.folder),
      `the folder is still there\n${run.output()}`,
    )
  }, 60_000)
})

describe('NIGEL_TEST_DATABASE_LOG=1', () => {
  it('prints the log of the server as it comes', async () => {
    let run: ChildRun | undefined
    try {
      run = await startRun({
        NIGEL_TEST_DATABASE_LOG: '1',
        EXIT_BEFORE_TEARDOWN: '1',
      })
      await run.ended
      assert.include(run.output(), serverIsReady)
    } finally {
      await cleanUp(run)
    }
  }, 60_000)
})

it('leaves shared server folders alone when host PIDs are invisible', async () => {
  const list = vi.spyOn(promises, 'readdir').mockResolvedValue([])
  syncBuiltinESMExports()
  vi.stubEnv('NIGEL_TEST_PRIVATE_TMPDIR', '1')
  try {
    vi.stubEnv('TMPDIR', directory)
    assert.equal(await serverDirectory(), directory)
    vi.stubEnv('TMPDIR', undefined)
    await expect(serverDirectory()).rejects.toThrow(/private TMPDIR/)
    expect(list).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    list.mockRestore()
    syncBuiltinESMExports()
  }
})

// Why: the sweep matches the exact path in the private server's command line.
async function fixtureDirectory() {
  const root = await promises.realpath(tmpdir())
  return mkdtemp(join(root, 'nigel-setup-test-'))
}
