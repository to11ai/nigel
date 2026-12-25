import { existsSync } from 'node:fs'
import { mkdtempDisposable, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, expect, test } from 'vitest'
import { freePort } from '../../src/local/postgres.ts'
import { issue, merged } from '../helpers/acceptance.ts'
import { install, launch } from './foreground.ts'

async function journey(
  up: Awaited<ReturnType<typeof launch>>,
  interrupt: boolean,
) {
  up.command(['apply', resolve(import.meta.dirname, '../../../../.nigel')])
  const { task, command } = up
  const { id } = task(
    'create',
    '--project',
    'nigel',
    '--title',
    issue.title,
    '--body',
    issue.body,
    '--label',
    ...issue.labels,
  )
  function wait(gate: string) {
    expect(JSON.parse(command(['task', 'wait', id], 4, 90000))).toMatchObject({
      state: 'waiting',
      waitsFor: { gates: [gate] },
    })
  }
  const plan = 'plan_approval'
  wait(plan)
  const first = task('approval', 'show', id, plan)
  expect(first.subject.result.steps).toEqual(['Document expiry'])
  if (interrupt) {
    await up.checkFold()
    throw new Error('Interrupted at first approval')
  }
  task('reject', id, plan, '--digest', first.digest, '--note', 'Name HTTP 410')
  wait(plan)
  const current = task('approval', 'show', id, plan)
  expect(current.subject.result.steps).toEqual([
    'Document expiry',
    'Name HTTP 410',
  ])
  expect(current.digest).not.toBe(first.digest)
  expect(
    JSON.parse(
      command(['task', 'approve', id, plan, '--digest', first.digest], 1),
    ),
  ).toMatchObject({ error: { code: 'digest_mismatch' } })
  task('approve', id, plan, '--digest', current.digest)
  wait('deviations')
  const deviations = task('approval', 'show', id, 'deviations')
  expect(deviations.subject.result).toMatchObject({
    head: merged.head,
    round: 3,
  })
  task('approve', id, 'deviations', '--digest', deviations.digest)
  wait('merged')
  const [gate] = task('show', id).gates
  task(
    'signal',
    id,
    'merged',
    '--digest',
    gate.digest,
    '--payload',
    JSON.stringify(merged),
  )
  expect(task('wait', id).state).toBe('finished')
  const folded = await up.checkFold(id)
  assert.isDefined(folded)
  expect(folded.results.approved_plan).toMatchObject({ plan: 2, approval: 2 })
  expect(folded.visits).toMatchObject({ implement: 3, correct: 1 })
  expect(
    Object.values(folded.runs)
      .filter((run) => run.stage === 'check')
      .map((run) => run.result),
  ).toMatchObject([
    { ok: false, classification: 'regression', head: '9'.repeat(40) },
    { ok: true, classification: 'passed', head: 'b'.repeat(40) },
    {
      ok: true,
      classification: 'passed',
      head: merged.head,
      tree: 'e'.repeat(40),
    },
  ])
  expect(task('result', 'show', id, 'verify_merge').value).toMatchObject({
    verified: true,
    ...merged,
    tree: 'e'.repeat(40),
  })
  expect(task('result', 'show', id, 'outcome').value).toMatchObject({
    verdict: 'met',
    landed: merged.landed,
  })
}

test.each(['success', 'failure'])(
  'installed issue journey cleans up on %s',
  { tags: ['installed-acceptance'] },
  async (scenario) => {
    const home = await mkdtempDisposable(
      join(await realpath(tmpdir()), 'issue-'),
    )
    {
      await using directory = home
      await install(directory.path)
      const up = await launch(directory.path, {
        grantConsent: true,
        preload: new URL('./providers.ts', import.meta.url),
      })
      async function run() {
        await using deployment = up
        expect(await deployment.snapshot()).toMatchObject({ status: 'ready' })
        for (const marker of ['fake-harness', 'fake-sandbox'])
          expect(existsSync(join(directory.path, marker))).toBe(true)
        await journey(deployment, scenario === 'failure')
      }
      if (scenario === 'failure')
        await expect(run()).rejects.toThrow('Interrupted at first approval')
      else await run()
      expect(up.child.exitCode).toBe(0)
      expect(existsSync(join(directory.path, 'data/pg/postmaster.pid'))).toBe(
        false,
      )
      await freePort(up.port)
      await freePort((await up.snapshot()).database.port)
      const report = JSON.parse(
        await readFile(join(directory.path, 'cleanup.json'), 'utf8'),
      )
      expect(report.created).toBeGreaterThan(0)
      expect(report.live).toBe(0)
      if (scenario === 'success') expect(report.problems).toEqual([])
    }
    expect(existsSync(home.path)).toBe(false)
  },
)
