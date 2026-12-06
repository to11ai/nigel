// Tests of the test server itself: what a run leaves behind and what it shows.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from 'vitest'
import { removeDeadFolders, startServer } from './database.ts'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nigel-setup-test-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** A folder as a server leaves it: the first line of postmaster.pid is its process id. */
async function folder(
  name: string,
  options: { pid?: number; ageMs?: number } = {},
) {
  const path = join(directory, name)
  await mkdir(path)
  if (options.pid !== undefined) {
    await writeFile(join(path, 'postmaster.pid'), `${options.pid}\n${path}\n`)
  }
  if (options.ageMs !== undefined) {
    const then = new Date(Date.now() - options.ageMs)
    await utimes(path, then, then)
  }
}

/** The id of a process that has ended. */
function deadPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  assert.isDefined(pid)
  return pid
}

const hour = 60 * 60 * 1000

describe('before a run starts a server', () => {
  it('removes the folders that killed runs left behind', async () => {
    await folder('nigel-test-dead-server', { pid: deadPid() })
    await folder('nigel-test-dead-server-in-initdb', { pid: -deadPid() })
    await folder('nigel-test-no-server-old', { ageMs: 2 * hour })
    await folder('nigel-test-running-server', { pid: process.pid })
    await folder('nigel-test-no-server-young')
    await folder('other-dead-server', { pid: deadPid() })

    await removeDeadFolders(directory)

    assert.deepStrictEqual((await readdir(directory)).sort(), [
      // A run may own the server, or be about to start one.
      'nigel-test-no-server-young',
      'nigel-test-running-server',
      // Not a folder of a test run.
      'other-dead-server',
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

// A run of the tests in a child process. It starts the test server the way
// every run does, prints where the server is, and waits to be interrupted.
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
        ...(process.env.TMPDIR === undefined
          ? {}
          : { TMPDIR: process.env.TMPDIR }),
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

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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
  if (run.child.exitCode === null && run.child.signalCode === null) {
    process.kill(-(run.child.pid ?? 0), 'SIGKILL')
  }
  if (isRunning(run.server.pid)) {
    process.kill(run.server.pid, 'SIGINT')
    await hasEnded(run.server.pid, 10_000)
  }
  await rm(run.server.folder, { recursive: true, force: true })
}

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
