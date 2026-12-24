import {
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { fileReceipt, install, launch, notes } from './foreground.ts'

async function race(
  starts: AsyncDisposableStack,
  home: string,
  grantConsent: boolean,
) {
  const a = starts.use(await launch(home, { grantConsent }))
  const b = starts.use(await launch(home, { grantConsent, exclude: a.port }))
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

test(
  'one owner preserves a review on restart and holds work across two starts after a crash',
  { tags: ['installed-acceptance'] },
  restartAfterCrash,
)

async function restartAfterCrash() {
  await using home = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'foreground-'),
  )
  await using starts = new AsyncDisposableStack()
  await install(home.path)
  await notes(home.path)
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
  await fileReceipt(join(home.path, 'ready'), (value) => value === '')
  const receipt = await readFile(published, 'utf8')
  expect(receipt).toMatch(/^.+\n$/)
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
      notes: expect.arrayContaining([
        expect.stringMatching(/nigel task recovery .*restart nigel up/),
      ]),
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
      await using independent = await launch(home.path, {
        folder: 'other',
        grantConsent: true,
      })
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
}
