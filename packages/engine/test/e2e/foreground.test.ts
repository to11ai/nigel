import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { expect, test } from 'vitest'
import { withFolder } from '../../src/local/folder.ts'
import { freePort } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { driftOf } from '../helpers/fold.ts'

async function install(home: string) {
  const engine = fileURLToPath(new URL('../../', import.meta.url))
  const { packageManager } = JSON.parse(
    await readFile(join(engine, '../../package.json'), 'utf8'),
  )
  await writeFile(
    join(home, 'package.json'),
    JSON.stringify({ private: true, packageManager }),
  )
  execFileSync(
    'pnpm',
    [
      '--offline',
      '--ignore-workspace',
      '--ignore-scripts',
      'add',
      `link:${engine}`,
    ],
    { cwd: home, timeout: 15000 },
  )
  const definition = join(home, 'notes')
  await mkdir(join(definition, 'environments'), { recursive: true })
  await writeFile(
    join(definition, 'environments/desk.yaml'),
    'sandbox: local\n',
  )
  await writeFile(
    join(definition, 'project.yaml'),
    `schema: v1
name: notes
process:
  start: draft
  stages:
    draft:
      environment: desk
      run: echo draft
      repeatable: true
    review:
      needs: draft
      approval: { who: approver, timeout: 1h }
    publish:
      needs: review
      environment: desk
      run: |
        echo receipt > evidence
        pwd >> '${home.replaceAll("'", "'\\''")}/published'
        exec sleep 90
      repeatable: false
`,
  )
}

// If restart fails before it can reclaim PostgreSQL, the killed controller
// cannot stop it. Match both the private directory and detached group.
async function stopOrphan(data: string, group: number) {
  const pg = join(data, 'pg')
  const record = join(pg, 'postmaster.pid')
  const pid = await readFile(record, 'utf8')
    .then((text) => Number(text.split('\n')[0]))
    .catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return
  const ps = spawnSync(
    '/bin/ps',
    ['-ww', '-p', String(pid), '-o', 'pgid=,command='],
    { encoding: 'utf8' },
  )
  if (
    Number(ps.stdout.trim().split(/\s/)[0]) !== group ||
    !ps.stdout.includes(`/postgres -D ${pg} -p `)
  )
    return
  process.kill(pid, 'SIGINT')
  await expect
    .poll(() => readFile(record, 'utf8').catch((error) => error.code), {
      timeout: 10000,
    })
    .toBe('ENOENT')
}

async function launch(
  home: string,
  folder = 'data',
  grantConsent = false,
  exclude?: number,
) {
  const port = await freePort(0, exclude)
  const env = {
    HOME: home,
    PATH: `${home}/node_modules/.bin:${dirname(process.execPath)}:/usr/bin:/bin`,
    NIGEL_DATA: join(home, folder),
    NIGEL_URL: `http://127.0.0.1:${port}`,
  }
  const args = ['up', '--port', String(port), '--json']
  if (grantConsent) args.push('--trusted-local')
  const child = spawn('nigel', args, { cwd: home, env, detached: true })
  await once(child, 'spawn')
  const closed = once(child, 'close')
  child.stderr.resume()
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk
  })
  function command(args: string[], status = 0) {
    const result = spawnSync('nigel', [...args, '--json'], {
      cwd: home,
      env,
      timeout: 15000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    })
    if (result.error) throw result.error
    expect(
      result.status,
      `${args.join(' ')}: ${result.stdout}${result.stderr}`,
    ).toBe(status)
    return result.stdout
  }
  const task = (...args: string[]) => JSON.parse(command(['task', ...args]))
  return {
    port,
    child,
    async exit() {
      const force = setTimeout(() => child.kill('SIGKILL'), 15000)
      try {
        return await closed
      } finally {
        clearTimeout(force)
      }
    },
    async checkFold() {
      const { database } = JSON.parse(output)
      const { app } = JSON.parse(
        await readFile(join(env.NIGEL_DATA, 'db.json'), 'utf8'),
      )
      const connect = Database.connect(
        `postgres://${app.user}:${app.password}@127.0.0.1:${database.port}/postgres`,
      )
      expect(
        await Effect.runPromise(
          Effect.scoped(Effect.flatMap(connect, driftOf)),
        ),
      ).toEqual([])
    },
    task,
    history: (id: string) => command(['task', 'tail', id, '-n', '100']),
    draft() {
      command(['apply', 'notes'])
      const { id } = task('create', '--project', 'notes', '--title', 'Publish')
      expect(JSON.parse(command(['task', 'wait', id], 4))).toMatchObject({
        state: 'waiting',
        waitsFor: { gates: ['review'] },
      })
      return id
    },
    async snapshot() {
      await expect.poll(() => output, { timeout: 15000 }).toContain('\n')
      return JSON.parse(output)
    },
    async [Symbol.asyncDispose]() {
      const stopping = child.exitCode === null && child.signalCode === null
      if (stopping) child.kill('SIGTERM')
      const result = await this.exit()
      const group = child.pid
      if (child.signalCode && group)
        await withFolder(env.NIGEL_DATA, () =>
          stopOrphan(env.NIGEL_DATA, group),
        )
      if (stopping) expect(result).toEqual([0, null])
    },
  }
}

async function race(
  starts: AsyncDisposableStack,
  home: string,
  grantConsent: boolean,
) {
  const a = starts.use(await launch(home, 'data', grantConsent))
  const b = starts.use(await launch(home, 'data', grantConsent, a.port))
  const [one, two] = await Promise.all([a.snapshot(), b.snapshot()])
  const [owner, loser] = one.status === 'ready' ? [a, b] : [b, a]
  expect([one, two]).toContainEqual(
    expect.objectContaining({ status: 'ready', executions: [] }),
  )
  expect([one, two]).toContainEqual({
    error: {
      code: 'startup_failed',
      message: expect.stringMatching(
        /Another local deployment is (starting|running)/,
      ),
    },
  })
  expect(await loser.exit()).toEqual([1, null])
  return owner
}

test('one owner preserves a review on restart and holds work across two starts after a crash', async () => {
  await using home = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'foreground-'),
  )
  await using starts = new AsyncDisposableStack()
  await install(home.path)
  const owner = await race(starts, home.path, true)
  const id = owner.draft()
  const history = owner.history(id)
  expect(history).toContain('run.started')
  expect(history).toContain('gate.opened')
  const token = await readFile(join(home.path, 'data', 'token'), 'utf8')
  owner.child.kill('SIGINT')
  expect(await owner.exit()).toEqual([0, null])
  const draft = history
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((event) => event.type === 'run.started')
  const root = join(home.path, 'data', 'workspaces')
  const disposable = join(root, `${draft.run}-1`)
  const unrelated = join(root, `${draft.run}-2`)
  for (const dir of [disposable, unrelated]) {
    await mkdir(dir)
    await writeFile(join(dir, '.nigel-sandbox'), '')
  }
  const restart = await race(starts, home.path, false)
  await expect(
    readFile(join(disposable, '.nigel-sandbox')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(unrelated, '.nigel-sandbox'), 'utf8')).toBe('')
  expect(
    (await readFile(join(home.path, 'data', 'token'), 'utf8')) === token,
  ).toBe(true)
  expect(restart.history(id)).toBe(history)
  const { digest } = restart.task('approval', 'show', id, 'review')
  restart.task('approve', id, 'review', '--digest', digest)
  const published = join(home.path, 'published')
  await expect
    .poll(() => readFile(published, 'utf8'), { timeout: 10000 })
    .toMatch(/^.+\n$/)
  const receipt = await readFile(published, 'utf8')
  const { run } = restart.task('show', id)
  expect(run).toMatchObject({ stage: 'publish', attempt: 1 })
  const interrupted = restart.history(id)
  restart.child.kill('SIGKILL')
  expect(await restart.exit()).toEqual([null, 'SIGKILL'])
  let pending = ''
  for (let start = 1; start <= 2; start++) {
    await using held = await launch(home.path)
    expect(await held.snapshot()).toMatchObject({
      status: 'recovery_required',
      executions: [
        { task: id, run: run.id, attempt: 1, termination_pending: true },
      ],
    })
    if (start === 1) {
      pending = held.task(
        'create',
        '--project',
        'notes',
        '--title',
        'Another',
      ).id
    } else {
      await using independent = await launch(home.path, 'other', true)
      expect(await independent.snapshot()).toMatchObject({
        status: 'ready',
        executions: [],
      })
      expect(independent.draft()).not.toBe(id)
      await independent.checkFold()
    }
    expect(held.task('show', pending)).toMatchObject({
      queuedRun: { id: expect.any(String) },
    })
    expect(held.history(pending)).not.toContain('run.started')
    const recovered = held.history(id)
    expect(recovered.startsWith(interrupted)).toBe(true)
    expect(recovered.match(/run\.lease_expired/g)).toHaveLength(1)
    expect(recovered).toContain('outcome_unknown')
    expect(held.task('recovery', id).executions).toMatchObject([
      {
        run: run.id,
        inspection: {
          evidence: expect.stringMatching(/^(groups_absent|occupied)$/),
          outcome: 'needs_person',
        },
      },
    ])
    await held.checkFold()
    expect(await readFile(published, 'utf8')).toBe(receipt)
    expect(await readFile(join(receipt.trimEnd(), 'evidence'), 'utf8')).toBe(
      'receipt\n',
    )
  }
}, 120000)
