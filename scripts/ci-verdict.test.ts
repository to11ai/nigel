import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { replayCancellation } from './ci-cancellation.ts'
import { verdict } from './ci-verdict.ts'

const pins = {
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  tree: 'c'.repeat(40),
}
const success = { ...pins, attempt: '1', outcome: 'success' }
const results = {
  static: success,
  root: success,
  pure: success,
  database: success,
  smoke: success,
  affected: success,
}

test('only complete matching first outcomes pass the comparison', () => {
  assert.deepEqual(verdict(pins, '1', results), [])
  assert.deepEqual(
    verdict(pins, '1', {
      static: { ...success, base: pins.head },
      root: { ...success, head: pins.base },
      pure: { ...success, tree: pins.head },
      database: { ...success, outcome: 'failure' },
    }),
    [
      'static: wrong base',
      'root: wrong head',
      'pure: wrong tree',
      'database: failure',
      'smoke: missing',
      'affected: missing',
    ],
  )
})

test('only main pushes can exclude affected with a reason', () => {
  const { affected, ...full } = results
  assert.deepEqual(verdict(pins, '1', full, 'push', 'PR feedback only'), [])
  assert.deepEqual(verdict(pins, '1', full, 'push', '  '), [
    'affected: missing reason',
  ])
  assert.deepEqual(
    verdict(pins, '1', full, 'pull_request', 'PR feedback only'),
    ['affected: missing'],
  )
})

test('a successful retry cannot clear interrupted or skipped work', () => {
  assert.deepEqual(
    verdict(pins, '1', {
      ...results,
      root: { ...success, outcome: 'skipped' },
      pure: { ...success, outcome: 'cancelled' },
      database: { ...success, attempt: '2' },
    }),
    ['root: skipped', 'pure: cancelled', 'database: not attempt 1'],
  )
  assert.deepEqual(verdict(pins, '2', results), ['rerun: consult attempt 1'])
})

const oldRun = {
  event: 'pull_request',
  pr: 7,
  head: pins.head,
  jobs: {
    pure: { outcome: 'in_progress', seconds: 17 },
    database: { outcome: 'failure', seconds: 11 },
  },
}
const current = { pr: 7, head: 'd'.repeat(40) }
const update = {
  action: 'synchronize',
  pr: 7,
  before: oldRun.head,
  after: current.head,
}

test('supersession keeps failures and spent runner time and cannot pass the comparison', () => {
  const replay = replayCancellation(oldRun, update, current)
  assert.equal(replay.runnerSeconds, 28)
  const incomplete = {
    ...oldRun,
    jobs: { ...oldRun.jobs, pure: { ...oldRun.jobs.pure, seconds: null } },
  }
  assert.equal(
    replayCancellation(incomplete, update, current).runnerSeconds,
    null,
  )
  assert.deepEqual(
    verdict(pins, '1', {
      ...results,
      pure: { ...success, outcome: replay.outcomes.pure ?? '' },
      database: { ...success, outcome: replay.outcomes.database ?? '' },
    }),
    ['pure: cancelled', 'database: failure'],
  )
})

test('a late synchronize cannot cancel the newest head, even after a force push back', () => {
  const newest = { pr: 7, head: oldRun.head }
  const restored = { ...update, before: current.head, after: newest.head }
  const runs = [oldRun, { ...oldRun, head: current.head }]
  const decisions = [restored, update].map((delivery) =>
    runs.map((run) => replayCancellation(run, delivery, newest).outcomes.pure),
  )
  assert.deepEqual(decisions, [
    ['in_progress', 'cancelled'],
    ['in_progress', 'in_progress'],
  ])
})

test('a PR update leaves main and other PRs checking the same commit alone', () => {
  const main = { ...oldRun, event: 'push' }
  const other = { ...oldRun, pr: 8 }
  for (const run of [main, other]) {
    const replay = replayCancellation(run, update, current)
    assert.equal(replay.outcomes.pure, 'in_progress', run.event)
  }
})

test('label changes cannot replace a same-head decision or prove a head transition', () => {
  const sameHead = { ...current, head: oldRun.head }
  const label = { action: 'labeled', pr: 7, after: oldRun.head }
  assert.equal(
    replayCancellation(oldRun, label, sameHead).outcomes.pure,
    'in_progress',
  )
  const stale = { ...update, action: 'unlabeled' }
  assert.equal(
    replayCancellation(oldRun, stale, current).outcomes.pure,
    'in_progress',
  )
})

test('supersession needs the exact predecessor and a distinct, independently observed head', () => {
  const unrelated = { ...update, before: 'e'.repeat(40) }
  assert.equal(
    replayCancellation(oldRun, unrelated, current).outcomes.pure,
    'in_progress',
  )
  for (const observation of [
    null,
    { ...current, pr: 8 },
    { ...current, head: oldRun.head },
    { ...current, head: '' },
  ]) {
    const delivery = { ...update, after: observation?.head ?? current.head }
    const replay = replayCancellation(oldRun, delivery, observation)
    assert.equal(replay.outcomes.pure, 'in_progress')
  }
})

function actions(
  cwd: string,
  event: 'pull_request' | 'push',
  base: string,
  head?: string,
) {
  const env = {
    PATH: process.env.PATH,
    GITHUB_EVENT_NAME: event,
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    }).trim(),
    BASE: base,
    HEAD_SHA: head,
    CHECK: 'failure',
    MATRIX: 'success',
    EARLY: event === 'push' ? 'skipped' : 'success',
    EXCLUSION: event === 'push' ? 'PR feedback only' : '',
    OUTCOME: 'success',
  }
  const command = [resolve('scripts/ci-verdict.ts')]
  const outputs: Record<string, string> = {}
  for (const part of Object.keys(results)) {
    if (event === 'push' && part === 'affected') continue
    const line = execFileSync(process.execPath, [...command, part], {
      cwd,
      env: { ...env, BASE: event === 'push' ? base : '', HEAD_SHA: undefined },
      encoding: 'utf8',
    }).trim()
    assert.ok(line.startsWith(`${part}=`))
    outputs[part] = line.slice(part.length + 1)
  }
  const run = (split = true) =>
    spawnSync(process.execPath, command, {
      cwd,
      env: {
        ...env,
        RESULTS: JSON.stringify({
          ...outputs,
          root: split ? undefined : outputs.root,
        }),
        ROOT: split ? outputs.root : undefined,
        AFFECTED: outputs.affected,
      },
      encoding: 'utf8',
    })
  return { env, outputs, run }
}

test('PR evidence binds the event base and head to the ordered merge parents', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync(resolve('.amp/in/orb-backup/verdict-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    }).trim()
  git('init', '-q')
  git('config', 'user.name', 'alice')
  git('config', 'user.email', 'alice@example.org')
  const tree = git('write-tree')
  const ancestor = git('commit-tree', tree, '-m', 'ancestor')
  const base = git('commit-tree', tree, '-p', ancestor, '-m', 'base')
  const head = git('commit-tree', tree, '-p', ancestor, '-m', 'head')
  git(
    'update-ref',
    'HEAD',
    git('commit-tree', tree, '-p', base, '-p', head, '-m', 'merge'),
  )
  const shallow = resolve(cwd, 'shallow')
  git('clone', '-q', '--depth=2', `file://${cwd}`, shallow)
  const { env, outputs, run } = actions(shallow, 'pull_request', base, head)
  const select = () =>
    spawnSync(
      process.execPath,
      [resolve('scripts/ci-verdict.ts'), '--affected-base'],
      {
        cwd: shallow,
        env,
        encoding: 'utf8',
      },
    )
  const selectsBase = () => {
    const result = select()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), base)
  }
  selectsBase()
  env.BASE = ancestor
  assert.throws(() =>
    git(
      '-C',
      shallow,
      'rev-parse',
      '--quiet',
      '--verify',
      `${ancestor}^{tree}`,
    ),
  )
  selectsBase()
  const rejected = (message: RegExp) => {
    const result = select()
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  }
  env.HEAD_SHA = base
  rejected(/PR head/)
  env.HEAD_SHA = head
  const merge = env.GITHUB_SHA
  env.GITHUB_SHA = base
  rejected(/Wrong integration checkout/)
  git('-C', shallow, 'checkout', '-q', base)
  rejected(/two parents/)
  git('-C', shallow, 'checkout', '-q', merge)
  env.GITHUB_SHA = merge
  git('-C', shallow, 'fetch', '-q', 'origin', ancestor)
  assert.equal(git('-C', shallow, 'rev-parse', `${ancestor}^{tree}`), tree)
  assert.equal(
    git('-C', shallow, 'rev-list', '--count', '--first-parent', 'HEAD'),
    '2',
  )
  selectsBase()
  const extra = git(
    'commit-tree',
    tree,
    '-p',
    base,
    '-p',
    head,
    '-p',
    ancestor,
    '-m',
    'extra',
  )
  git('-C', shallow, 'fetch', '-q', 'origin', extra)
  git('-C', shallow, 'checkout', '-q', extra)
  env.GITHUB_SHA = extra
  rejected(/two parents/)
  git('-C', shallow, 'checkout', '-q', merge)
  env.GITHUB_SHA = merge
  env.BASE = base
  for (const [part, output] of Object.entries(outputs)) {
    assert.deepEqual(JSON.parse(output), { ...success, part, base, head, tree })
  }
  assert.equal(run().status, 0)
  env.BASE = head
  env.HEAD_SHA = base
  const swapped = run()
  assert.equal(swapped.status, 1)
  assert.match(swapped.stdout, /static: wrong base[\s\S]*affected: wrong head/)
  env.BASE = ancestor
  env.HEAD_SHA = head
  const staleBase = run()
  assert.equal(staleBase.status, 1)
  assert.match(staleBase.stdout, /wrong base/)
  assert.doesNotMatch(staleBase.stdout, /wrong head/)
  env.BASE = base
  env.HEAD_SHA = ancestor
  const staleHead = run()
  assert.equal(staleHead.status, 1)
  assert.match(staleHead.stdout, /wrong head/)
  assert.doesNotMatch(staleHead.stdout, /wrong base/)
  env.HEAD_SHA = head
  delete outputs.smoke
  const missing = run()
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /smoke: missing/)
})

test('Actions reports the split independently of the required check', () => {
  const { env, outputs, run } = actions(process.cwd(), 'push', pins.base)
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Required check: failure/)
  assert.match(first.stdout, /Advisory parallel verdict: pass/)
  assert.match(first.stdout, /PR feedback only/)
  assert.equal(run(false).status, 0)
  env.MATRIX = 'cancelled'
  assert.equal(run().status, 1)
  outputs.root = 'private malformed output'
  delete outputs.pure
  const incomplete = run()
  assert.equal(incomplete.status, 1)
  assert.match(incomplete.stdout, /root: missing[\s\S]*pure: missing/)
  assert.doesNotMatch(incomplete.stdout, /private/)
})
