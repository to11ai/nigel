import {
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { expect, test } from 'vitest'
import { inspectLocalWork } from '../../src/sandbox/local.ts'
import { workPrefix } from '../../src/sandbox/process.ts'
import { install, launch, notes } from './foreground.ts'

const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`

test.each(['intact', 'missing'])(
  'holds detached work across repeated crashes with %s evidence',
  async (records) => {
    await using home = await mkdtempDisposable(
      join(await realpath(tmpdir()), 'restart-'),
    )
    await install(home.path)
    const child = join(import.meta.dirname, 'detached.mjs')
    await notes(
      home.path,
      `exec ${quote(process.execPath)} ${quote(child)} ${quote(home.path)}`,
    )
    await using owner = await launch(home.path, { grantConsent: true })
    expect(await owner.snapshot()).toMatchObject({ status: 'ready' })
    const id = owner.draft()
    const { digest } = owner.task('approval', 'show', id, 'review')
    owner.task('approve', id, 'review', '--digest', digest)
    await expect
      .poll(() => readFile(join(home.path, 'ready'), 'utf8'), {
        timeout: 10000,
      })
      .toBe('')
    const { run } = owner.task('show', id)
    expect(run).toMatchObject({ stage: 'publish', attempt: 1 })
    const root = join(home.path, 'data', 'workspaces')
    const sandbox = `${run.id}-1`
    const dir = join(root, sandbox)
    const names = (await readdir(dir)).filter((name) =>
      name.startsWith(workPrefix),
    )
    expect(names).toHaveLength(1)
    const probe = inspectLocalWork(root, sandbox)
    expect((await Effect.runPromise(probe)).groups).toBe('occupied')
    owner.child.kill('SIGKILL')
    expect(await owner.exit()).toEqual([null, 'SIGKILL'])
    if (records === 'missing')
      for (const name of names) await unlink(join(dir, name))
    let pending = ''
    // Why one stack: disposing a killed controller reclaims its PostgreSQL
    // server before the next startup can recover it.
    await using starts = new AsyncDisposableStack()
    for (const crash of [1, 2]) {
      const record = await readFile(
        join(home.path, 'data', 'pg', 'postmaster.pid'),
        'utf8',
      )
      expect(record).toMatch(/^[1-9]\d*\n/)
      process.kill(Number(record.split('\n')[0]), 0)
      const start = performance.now()
      const a = starts.use(await launch(home.path))
      const b = starts.use(await launch(home.path, { exclude: a.port }))
      const [one, two] = await Promise.all([a.snapshot(), b.snapshot()])
      const restartMs = performance.now() - start
      const [held, loser, snapshot, failure] = one.status
        ? [a, b, one, two]
        : [b, a, two, one]
      expect(failure.error).toMatchObject({
        code: 'startup_failed',
        message: expect.stringMatching(
          /Another local deployment is (starting|running)/,
        ),
      })
      expect(await loser.exit()).toEqual([1, null])
      expect(snapshot).toMatchObject({
        status: 'recovery_required',
        executions: [
          { task: id, run: run.id, attempt: 1, termination_pending: true },
        ],
      })
      const begin = performance.now()
      const { groups } = await Effect.runPromise(probe)
      const inspectionMs = performance.now() - begin
      expect(groups).toBe(records === 'missing' ? 'unknown' : 'absent')
      const { executions } = held.task('recovery', id)
      expect(executions).toMatchObject([
        {
          run: run.id,
          inspection: {
            outcome: 'needs_person',
            evidence: records === 'missing' ? 'unknown' : 'groups_absent',
          },
        },
      ])
      if (!pending)
        pending = held.task(
          'create',
          '--project',
          'notes',
          '--title',
          'Another',
        ).id
      expect(held.task('show', pending).queuedRun.id).toEqual(
        expect.any(String),
      )
      expect(held.history(pending)).not.toContain('run.started')
      const history = held.history(id)
      expect(history.match(/run\.lease_expired/g)).toHaveLength(1)
      const inspections = history
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === 'execution.inspected')
      expect(inspections).toMatchObject([
        { run: run.id, attempt: 1, payload: { outcome: 'retry' } },
        { run: run.id, attempt: 1, payload: { outcome: 'needs_person' } },
      ])
      expect(history).toContain('outcome_unknown')
      expect(await readFile(join(home.path, 'published'), 'utf8')).toMatch(
        /^.+\n$/,
      )
      await held.checkFold()
      console.log(
        JSON.stringify({
          records,
          crash,
          restartMs,
          inspectionMs,
          groups,
          runner: snapshot.runner,
        }),
      )
      if (crash === 1) {
        held.child.kill('SIGKILL')
        expect(await held.exit()).toEqual([null, 'SIGKILL'])
      }
    }
    const staging = join(home.path, 'challenge.tmp')
    await writeFile(staging, 'after restart')
    await rename(staging, join(home.path, 'challenge'))
    await expect
      .poll(() => readFile(join(home.path, 'answer'), 'utf8'), {
        timeout: 3000,
      })
      .toBe('after restart')
  },
  120000,
)
