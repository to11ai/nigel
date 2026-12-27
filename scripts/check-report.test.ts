import assert from 'node:assert/strict'
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { type TestContext, test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { type CheckReport, taskFailure } from './check-report.ts'
import { checkpoint } from './checkpoint.ts'
import { compareReports } from './classify.ts'
import { noHarness } from './fixtures/no-harness.ts'

function checkout(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'check-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(
    join(cwd, 'pnpm-workspace.yaml'),
    'packages: [packages/*]\nshellEmulator: true\n',
  )
  writeFileSync(
    join(cwd, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
  )
  const { packageManager, scripts } = JSON.parse(
    readFileSync('package.json', 'utf8'),
  )
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: 'api',
      packageManager,
      scripts: { check: scripts.check, lint: 'node lint.js' },
    }),
  )
  writeFileSync(
    join(cwd, 'turbo.json'),
    JSON.stringify({ tasks: { '//#lint': {}, test: {}, '//#typecheck': {} } }),
  )
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n.turbo/\n')
  writeFileSync(join(cwd, 'lint.js'), `console.log('full evidence')`)
  // Why: a hook can point Git at the caller's worktree and index despite cwd.
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key]
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', 'alice')
  git('config', 'user.email', 'alice@example.org')
  git('config', 'commit.gpgSign', 'false')
  git('add', '.')
  git('commit', '-qm', 'fixture')
  env.PATH = [
    noHarness(t),
    resolve('node_modules/.bin'),
    process.env.PATH,
  ].join(delimiter)
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('scripts/check-report.ts'), ...args], {
      cwd,
      encoding: 'utf8',
      env,
    })
  const commit = (file: string, text: string) => {
    writeFileSync(join(cwd, file), text)
    git('add', file)
    git('commit', '-qm', file)
    return git('rev-parse', 'HEAD')
  }
  return { cwd, env, git, run, commit, revision: git('rev-parse', 'HEAD') }
}

test('ordinary CI excludes only root tests while the full check still runs them', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.test = 'node -e "process.exit(7)"'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(
    join(cwd, 'turbo.json'),
    JSON.stringify({
      tasks: { '//#lint': {}, '//#test': {}, typecheck: {}, test: {} },
    }),
  )
  mkdirSync(join(cwd, 'packages/engine'), { recursive: true })
  writeFileSync(
    join(cwd, 'packages/engine/package.json'),
    JSON.stringify({
      name: '@nigel/engine',
      scripts: { typecheck: 'node -e "0"', test: 'node -e "0"' },
    }),
  )
  const ordinary = run('--actions=ordinary')
  assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr)
  assert.equal(JSON.parse(ordinary.stdout).status, 'passed')
  const full = run('--json')
  assert.equal(full.status, 1)
  assert.deepEqual(JSON.parse(full.stdout).failedTasks, ['//#test'])
  writeFileSync(join(cwd, 'lint.js'), 'process.exit(1)')
  assert.equal(run('--actions=ordinary').status, 1)
})

test('Actions keeps runner activity only for failed queued evaluate samples', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const mode of ['pending','empty','committed','invalid','passed']) {
      const committed = mode === 'committed'
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
        id:'-1_2', state:mode === 'passed' ? 'passed' : 'failed',
        checkpoint:{step:'factory.review', stage:'evaluate', run:committed?'running':'queued', attempt:committed?1:null,
          runnerClaims:{polls:mode === 'invalid'?201:180, pendingAtFirst:false, started:true,
            pending:mode === 'pending', empty:mode === 'empty', error:'fake-secret'}}
      }))
    }
    process.exitCode = 1`,
  )
  const result = run('--actions')
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  const { timings } = JSON.parse(result.stdout)
  assert.deepEqual(
    timings.map(
      (row: { checkpoint?: { runnerClaims: unknown } }) =>
        row.checkpoint?.runnerClaims,
    ),
    [
      {
        polls: 180,
        pendingAtFirst: false,
        started: true,
        pending: true,
        empty: false,
      },
      {
        polls: 180,
        pendingAtFirst: false,
        started: true,
        pending: false,
        empty: true,
      },
      undefined,
      undefined,
      undefined,
    ],
  )
})

test('Actions keeps claim counts only for a failed initial wait without a session', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(
    join(cwd, 'lint.js'),
    `const held = {started:1, empty:0, pending:true, extra:'private'}
    const initial = {phase:'initial', sessions:0, events:['run.queued'], claims:held}
    for (const [state, wait] of [
      ['failed', initial],
      ['failed', {...initial, claims:{started:21, empty:21, pending:false}}],
      ['passed', initial], ['pending', initial],
      ['failed', {...initial, phase:'completion'}], ['failed', {...initial, sessions:1}],
      ...[{started:22}, {started:-1}, {started:1.5}, {started:2, empty:0.5}, {empty:-1}, {empty:1},
          {pending:'private'}, {started:'1'}].map(bad => ['failed', {...initial, claims:{...held,...bad}}])
    ]) console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
      id:'-1_2', file:'test/runner/wait.test.ts', state, wait
    }))
    process.exitCode = 23`,
  )
  const result = run('--actions')
  assert.equal(result.status, 23)
  assert.doesNotMatch(result.stdout + result.stderr, /private/)
  const { timings } = JSON.parse(result.stdout)
  assert.deepEqual(timings[0].wait.claims, {
    started: 1,
    empty: 0,
    pending: true,
  })
  assert.deepEqual(timings[1].wait.claims, {
    started: 21,
    empty: 21,
    pending: false,
  })
  assert.equal(timings.length, 14)
  for (const row of timings.slice(2)) assert.equal(row.wait?.claims, undefined)
  assert.deepEqual(timings[6].wait.events, ['run.queued'])
})

test('Actions keeps only bounded factory progress on a failed wait', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  const phases = [
    'claimPending',
    'received',
    'executing',
    'submitting',
    'returned',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const phase of [...${JSON.stringify(phases)}, 'fake-secret', 'passed']) {
      const progress = phase === 'fake-secret'
        ? {entry:1e30, phase, verdict:phase, observation:phase}
        : {entry:2, phase, verdict:'succeeded', observation:'stop', id:'fake-secret'}
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
        id:'-1_2', state:phase === 'passed' ? 'passed' : 'failed',
        checkpoint:{step:'reviews.entry2Stop', stage:'security', run:'running', attempt:1, progress}
      }))
    }
    process.exitCode = 1`,
  )
  const result = run('--actions')
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  const { timings } = JSON.parse(result.stdout)
  assert.deepEqual(
    timings.map(
      (row: { checkpoint?: { progress: unknown } }) => row.checkpoint?.progress,
    ),
    [
      ...phases.map((phase) => ({
        entry: 2,
        phase,
        verdict: 'succeeded',
        observation: 'stop',
      })),
      { entry: null, phase: null, verdict: null, observation: null },
      undefined,
    ],
  )
})

function actionsChild(t: TestContext, source: string) {
  const { cwd, env } = checkout(t)
  writeFileSync(join(cwd, 'child.cjs'), source)
  writeFileSync(join(cwd, 'pnpm'), '#!/bin/sh\nexec node child.cjs\n', {
    mode: 0o755,
  })
  writeFileSync(join(cwd, 'pnpm.cmd'), '@node child.cjs\r\n')
  env.PATH = cwd + delimiter + env.PATH
  const reporter = spawn(
    process.execPath,
    [resolve('scripts/check-report.ts'), '--actions'],
    { cwd, env },
  )
  const output = { progress: '', json: '' }
  reporter.stdout.setEncoding('utf8').on('data', (chunk) => {
    output.json += chunk
  })
  reporter.stderr.setEncoding('utf8').on('data', (chunk) => {
    output.progress += chunk
  })
  return { reporter, output, closed: once(reporter, 'close'), cwd }
}

test('a closed Actions log cannot replace the check exit', async (t) => {
  const { reporter, output, closed } = actionsChild(t, 'process.exit(7)')
  reporter.stderr.destroy()
  assert.equal((await closed)[0], 7)
  assert.equal(JSON.parse(output.json).exit, 7)
})

test('Actions distinguishes silent pnpm exit from inherited pipes before JSON', async (t) => {
  const receipts = JSON.stringify(resolve('scripts/fixtures/receipts.ts'))
  const { reporter, output, closed, cwd } = actionsChild(
    t,
    `
    require('node:child_process').spawn(process.execPath, ['-e', String.raw\`
      require(${receipts}).receipts('.', ['release'], 5000)
        .then(() => require('node:fs').writeFileSync('released', 'yes'))
    \`], { stdio: 'inherit' }).unref()
    process.exit(7)
  `,
  )
  let beforeClose = ''
  createInterface({ input: reporter.stderr }).on('line', (line) => {
    if (!beforeClose && line.startsWith('check child-exit ')) {
      beforeClose = output.progress + output.json
      writeFileSync(join(cwd, 'release'), '')
    }
  })
  assert.equal((await closed)[0], 7)
  assert.equal(readFileSync(join(cwd, 'released'), 'utf8'), 'yes')
  assert.match(
    beforeClose,
    /^check start ms=\d+ root=unknown engine=unknown\ncheck child-exit ms=\d+ root=unknown engine=unknown\n$/,
  )
  assert.match(output.progress, /pipes-closed .*\ncheck report-complete .*\n$/)
  assert.equal(JSON.parse(output.json).status, 'infrastructure_error')
})

test('Actions bounds setup, individual case and cleanup observations before upload', async (t) => {
  const { output, closed } = actionsChild(
    t,
    `
    console.log('@nigel/engine:test: cache miss, executing 0123456789abcdef')
    for (let i = 0; i < 500; i++) {
      for (const phase of ['database-start','database-ready','tests-start','case','cleanup-start','cleanup-end','private'])
        console.log('@nigel/engine:test: nigel-progress ' + phase)
    }
    process.exitCode = 7
  `,
  )
  assert.equal((await closed)[0], 7)
  assert.doesNotMatch(output.progress, /private/)
  assert.deepEqual(
    [
      ...output.progress.matchAll(
        /^check (database-\w+|tests-start|cleanup-\w+|case) ms=/gm,
      ),
    ].map((m) => m[1]),
    [
      'database-start',
      'database-ready',
      'tests-start',
      'case',
      'cleanup-start',
      'cleanup-end',
    ],
  )
})

test('Actions publishes only bounded task observations and counts, never a verdict', async (t) => {
  const { output, closed } = actionsChild(
    t,
    `
    console.log('::error:://:test: cache miss, executing 0000000000000000')
    console.log('@nigel/engine:test:  ✓ |pure| secret.test.ts (999999999999 tests) 1ms')
    console.log('//:test: ✔ ' + 'x'.repeat(100000) + ' (1ms)')
    console.log('//:test: ℹ tests 0')
    console.log('@nigel/engine:test:  ✓ |database| private.test.ts (13 tests) 17ms')
    console.log('@nigel/engine:test:  ✓ |pure| secret.test.ts (2 tests) 1ms')
    for (let i = 0; i < 1000; i++) {
      console.log('//:lint: cache miss, executing 0123456789abcdef')
      console.log('//#lint:  ERROR  command (/private/) pnpm run lint exited (1)')
    }
    process.exitCode = 17
  `,
  )
  assert.equal((await closed)[0], 17)
  assert.equal(JSON.parse(output.json).status, 'infrastructure_error')
  assert.deepEqual(
    output.progress
      .trim()
      .split('\n')
      .map((line) => line.replace(/ms=\d{1,9} /, '')),
    [
      'check start root=unknown engine=unknown',
      'check start //#lint root=0 engine=15',
      'check finish //#lint root=0 engine=15',
      'check child-exit root=0 engine=15',
      'check pipes-closed root=0 engine=15',
      'check report-complete root=0 engine=15',
    ],
  )
})

test('Actions counts completed cases once across failure recaps and annotated files', async (t) => {
  const { output, closed } = actionsChild(
    t,
    `
    console.log('//:test: ✔ first (1ms)')
    console.log('//:test: ✖ second (2ms)')
    console.log('//:test: ℹ tests 2')
    console.log('//:test: ✖ second (2ms)')
    console.log('@nigel/engine:test:  ✓ |pure| a.test.ts (7 tests | 2 skipped | 1 todo) 1ms')
    console.log('@nigel/engine:test:  ✓ |database| b.test.ts (5 tests | 2 todo) 2ms')
    console.log('@nigel/engine:test:  ✓ |database| c.test.ts (4 tests | 3 skipped) 3ms')
    console.log('@nigel/engine:test:  ✓ |pure| d.test.ts (2 tests | 3 skipped) 4ms')
    console.log('//:lint: cache miss, executing 0123456789abcdef')
    console.log('@nigel/engine:test:  ✓  database  e.test.ts (57 tests) 15791ms')
    console.log('@nigel/engine:test:  ✓  pure  f.test.ts (3 tests | 1 skipped) 2ms')
    process.exitCode = 17
  `,
  )
  assert.equal((await closed)[0], 17)
  assert.match(output.progress, /start \/\/#lint ms=\d+ root=2 engine=8\n/)
  assert.match(output.progress, /report-complete ms=\d+ root=2 engine=67\n$/)
})

test('Actions stops progress and forwards termination before the report', async (t) => {
  const { reporter, output, closed } = actionsChild(
    t,
    `
    process.on('SIGTERM', () => {
      console.log('//:lint: cache miss, executing 0123456789abcdef')
      process.exitCode = 19
      clearTimeout(timer)
    })
    const timer = /* external deadline: fail if termination never arrives */ setTimeout(() => process.exit(9), 5000)
    console.log('//:test: ✔ private (1.234ms)')
    console.log('//:test: ▶ parent')
    console.log('//:test:   ✔ child (0.136226ms)')
    console.log('//:test:   ✖ second (0.264315ms)')
    console.log('@nigel/engine:typecheck: cache miss, executing 0123456789abcdef')
  `,
  )
  let before = ''
  createInterface({ input: reporter.stderr }).on('line', (line) => {
    if (!before && line.startsWith('check start @nigel/engine#typecheck ')) {
      before = output.progress + output.json
      reporter.kill('SIGTERM')
    }
  })
  const [code] = await closed
  assert.match(
    before,
    /start @nigel\/engine#typecheck ms=\d+ root=3 engine=unknown\n$/,
  )
  assert.equal(output.progress, before)
  if (process.platform !== 'win32') {
    assert.equal(code, 19)
    assert.equal(JSON.parse(output.json).status, 'incomplete')
  }
})

test('Actions distinguishes same-head and comparison failures without payloads', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  const steps = [
    'sameHead.firstAnswer',
    'sameHead.secondGate',
    'sameHead.secondStage',
    'sameHead.thirdGate',
    'sameHead.thirdStage',
    'sameHead.fifthVerdict',
    'sameHead.stop',
    'sameHead.state',
    'sameHead.visits',
    'comparison.reject',
    'comparison.pause',
    'comparison.state',
    'comparison.stage',
    'comparison.reason',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const step of [...${JSON.stringify(steps)}, 'sameHead.fake-secret', 'comparison.fake-secret']) {
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
        id:'-362434757_19', worker:1, state:'failed', start:101, ms:12,
        checkpoint:{step, stage:'standards_review', run:'queued', attempt:1, payload:'fake-secret', head:'a'.repeat(40)}
      }))
    }
    process.exitCode = 1`,
  )
  const result = run('--actions')
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret|a{40}/)
  const { timings } = JSON.parse(result.stdout)
  assert.equal(timings.length, steps.length + 2)
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(timings[index].checkpoint, {
      step,
      stage: 'standards_review',
      run: 'queued',
      attempt: 1,
    })
  }
  assert.equal(timings.at(-2).checkpoint, undefined)
  assert.equal(timings.at(-1).checkpoint, undefined)
})

test('Actions keeps the check exit and only publishes bounded facts per attempt', (t) => {
  const { cwd, env, run, revision, commit } = checkout(t)
  const head = commit(
    'lint.js',
    `
    console.error('FAIL fake-secret.test.ts > private transcript')
    console.log('::error::fake-secret', 'x'.repeat(100000))
    if (!require('node:fs').existsSync('.turbo/retry')) process.exit(17)
  `,
  )
  const integration = commit('base-change', 'from main')
  // Why: this fresh checkout exercises cache-miss progress. The outer
  // integration check forces a bypass, which emits a different diagnostic.
  delete env.TURBO_FORCE
  Object.assign(env, {
    CHECK_HEAD: head,
    CHECK_BASE: revision,
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1',
    SAMPLE: 'private environment',
  })
  const first = run('--actions')
  assert.equal(first.status, 17, first.stderr)
  assert.match(
    first.stderr,
    /start \/\/#lint .*\ncheck finish \/\/#lint .*\ncheck child-exit /,
  )
  assert.doesNotMatch(
    first.stdout + first.stderr,
    /fake-secret|private|::error::/,
  )
  assert.ok(first.stdout.length < 4096)
  const report = JSON.parse(first.stdout)
  assert.equal(report.integration, integration)
  assert.equal(report.base, revision)
  assert.equal(report.head, head)
  assert.equal(report.run, '123')
  assert.equal(report.attempt, 1)
  assert.equal(report.exit, 17)
  assert.ok(Number.isSafeInteger(report.durationMs) && report.durationMs >= 0)
  assert.equal(report.phase, '//#lint')
  assert.equal(report.workers, null)
  assert.equal(report.seed, null)
  assert.equal(report.status, 'failed')
  assert.ok(
    !readdirSync(join(cwd, '.turbo')).some((name) => name.startsWith('check-')),
  )
  writeFileSync(join(cwd, '.turbo/retry'), '')
  env.GITHUB_RUN_ATTEMPT = '2'
  const retry = run('--actions')
  assert.equal(retry.status, 0)
  assert.match(
    retry.stderr,
    /start \/\/#lint .*\ncheck finish \/\/#lint .*\ncheck child-exit /,
  )
  const later = JSON.parse(retry.stdout)
  assert.equal(later.integration, report.integration)
  assert.equal(later.run, report.run)
  assert.equal(later.attempt, 2)
  assert.equal(later.exit, 0)
  env.GITHUB_RUN_ID = '124'
  env.GITHUB_RUN_ATTEMPT = '1'
  env.CHECK_HEAD = commit('lint.js', '')
  const changed = JSON.parse(run('--actions').stdout)
  assert.equal(changed.attempt, 1)
  assert.notEqual(changed.integration, report.integration)
})

test('Actions masks timing records and preserves the exit without a Turbo report', (t) => {
  const { cwd, env, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  env.CHECK_BASE = 'fake-secret'
  env.GITHUB_OUTPUT = join(cwd, 'outputs')
  writeFileSync(env.GITHUB_OUTPUT, '')
  const reviews = [
    'reviews.initialGate',
    'reviews.initialStop',
    'reviews.entry2Stop',
    'reviews.entry3Gate',
    'reviews.entry3Stop',
    'reviews.entry4Gate',
    'reviews.entry4Stop',
  ]
  for (const exit of [0, 23]) {
    writeFileSync(
      join(cwd, 'lint.js'),
      `
      if (process.env.GITHUB_OUTPUT) require('node:fs').appendFileSync(process.env.GITHUB_OUTPUT, 'report=private.log')
      console.log('@nigel/engine:test: nigel-settings {"workers":3,"seed":731,"extra":"fake-secret"}')
      console.log('@nigel/engine:test: nigel-timing {malformed')
      for(let i=0;i<100;i++) console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
        file:'fake-secret', id:'-1_2', worker:2, state:i===4?'passed':'failed', start:101, ms:12,
        postgres: {phase:i===1?'fake-secret':'start', reason:i===2?'fake-secret':'bind', text:'fake-secret'},
        checkpoint: {step:['factory.review','expiry.end','redirect.reminder','fake-secret','expiry.id','factory.stage',
          ...${JSON.stringify(reviews)},'reviews.entry4Stop.fake-secret',['reviews.initialGate']][i],
          stage:i===5 ? 'no_plan' : i ? 'fake-secret' : 'implement', run:i ? 'fake-secret' : 'running',
          attempt:i ? 'fake-secret' : 2, payload:'fake-secret'},
        wait: {phase:['initial','completion','fake-secret'][i] ?? 'initial', sessions:1,
          entered:i ? 2300 : 'fake-secret', returned:i ? 6300 : null, text:'fake-secret',
          events:i ? ['question.asked','fake-secret','question.answered','steering.delivered'] : Array(40).fill('run.tools')},
        spans:[{phase:'e2e.review', start:101, ms:5, outcome:'completed'},
          {phase:'e2e.restart', start:106, ms:4, outcome:'failed', transcript:'fake-secret'},
          {phase:'drop', start:110, outcome:'interrupted', ms:3, extra:'fake-secret'}, {phase:'fake-secret'}]
      }))
      process.exitCode = ${exit}`,
    )
    const result = run('--actions')
    assert.equal(result.status, exit)
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), '')
    assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
    const row = JSON.parse(result.stdout)
    assert.equal(row.exit, exit)
    assert.equal(row.status, 'infrastructure_error')
    assert.equal(row.workers, 3)
    assert.equal(row.seed, 731)
    assert.equal(row.timings.length, 16)
    assert.deepEqual(row.timings[0].postgres, {
      phase: 'start',
      reason: 'bind',
    })
    assert.equal(row.timings[1].postgres, undefined)
    assert.equal(row.timings[2].postgres, undefined)
    assert.equal(row.timings[4].postgres, undefined)
    assert.deepEqual(row.timings[0].checkpoint, {
      step: 'factory.review',
      stage: 'implement',
      run: 'running',
      attempt: 2,
    })
    assert.deepEqual(row.timings[1].checkpoint, {
      step: 'expiry.end',
      stage: null,
      run: null,
      attempt: null,
    })
    assert.equal(row.timings[2].checkpoint.step, 'redirect.reminder')
    assert.equal(row.timings[3].checkpoint, undefined)
    assert.equal(row.timings[4].checkpoint, undefined)
    assert.equal(row.timings[5].checkpoint.stage, 'no_plan')
    for (const [index, step] of reviews.entries()) {
      assert.deepEqual(row.timings[6 + index].checkpoint, {
        step,
        stage: null,
        run: null,
        attempt: null,
      })
    }
    assert.equal(row.timings[13].checkpoint, undefined)
    assert.equal(row.timings[14].checkpoint, undefined)
    assert.deepEqual(row.timings[0].wait, {
      phase: 'initial',
      sessions: 1,
      entered: null,
      returned: null,
      events: Array(16).fill('run.tools'),
    })
    assert.deepEqual(row.timings[1].wait, {
      phase: 'completion',
      sessions: 1,
      entered: 2300,
      returned: 6300,
      events: ['question.asked', 'question.answered', 'steering.delivered'],
    })
    assert.equal(row.timings[2].wait, undefined)
    assert.deepEqual(row.timings[0].spans, [
      { phase: 'e2e.review', start: 101, ms: 5, outcome: 'completed' },
      { phase: 'e2e.restart', start: 106, ms: 4, outcome: 'failed' },
      { phase: 'drop', start: 110, outcome: 'interrupted', ms: 3 },
    ])
  }
})

test('Actions keeps only the fixed conflict and blocked read waits', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  const steps = [
    'conflict.pullRequest',
    'conflict.round1Deviations',
    'conflict.round2Deviations',
    'conflict.round3Deviations',
    'conflict.round4Deviations',
    'conflict.exhaustion',
    'blocked.startup',
    'blocked.firstPrompt',
    'blocked.lock',
    'blocked.query',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const step of [...${JSON.stringify(steps)}, 'conflict.round5Deviations', 'conflict.pullRequest.fake-secret', 'blocked.query.fake-secret']) {
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({id:'-1_2', state:'failed', checkpoint:{step, payload:'fake-secret'}}))
    }`,
  )
  const result = run('--actions')
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  assert.deepEqual(
    JSON.parse(result.stdout).timings.map(
      (row: { checkpoint?: { step: string } }) => row.checkpoint?.step,
    ),
    [...steps, undefined, undefined, undefined],
  )
})

test('Actions keeps only fixed held-comment redirect waits on failure', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  const steps = [
    'heldWait.waiting',
    'heldWait.fourthHeartbeat',
    'heldWait.secondMessage',
    'heldWait.finished',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const step of [...${JSON.stringify(steps)}, 'heldWait.secondMessage.fake-secret']) {
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({id:'-1_2', state:'failed', checkpoint:{step, payload:'fake-secret'}}))
    }
    process.exitCode = 23`,
  )
  const result = run('--actions')
  assert.equal(result.status, 23)
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  assert.deepEqual(
    JSON.parse(result.stdout).timings.map(
      (row: { checkpoint?: { step: string } }) => row.checkpoint?.step,
    ),
    [...steps, undefined],
  )
})

test('Actions keeps only the step for failed late heartbeat checks', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  // Why: the report keeps only 16 cases. Check all final steps at the shared
  // filter and send the two session checks through the reporter together.
  for (const step of [
    'lateHeartbeat.confirmationReplies',
    'lateHeartbeat.sessionStillOpen',
    'lateHeartbeat.sandboxClosed',
    'lateHeartbeat.eventsUnchanged',
    'lateHeartbeat.timeoutLog',
    'lateHeartbeat.sessionClosed',
  ]) {
    assert.deepEqual(checkpoint({ step, payload: 'fake-secret' }), { step })
    assert.equal(checkpoint({ step: `${step}.fake-secret` }), undefined)
  }
  const steps = [
    'lateHeartbeat.startup',
    'lateHeartbeat.expiry',
    'lateHeartbeat.heartbeat',
    'lateHeartbeat.cleanup',
    'lateHeartbeat.confirm',
    'lateHeartbeat.lateConfirm',
    'lateHeartbeat.final',
    'lateHeartbeat.sessionStillOpen',
    'lateHeartbeat.sessionClosed',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `function emit(step, state = 'failed') {
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({
        id:'-1_2', state, checkpoint:{step, stage:'plan', run:'running', attempt:1,
          progress:{entry:1}, runnerClaims:{polls:1}, payload:'fake-secret'}
      }))
    }
    for (const step of ${JSON.stringify(steps)}) emit(step)
    emit('lateHeartbeat.fake-secret')
    emit('lateHeartbeat.timeoutLog.fake-secret')
    emit('lateHeartbeat.confirm ')
    emit({step:'lateHeartbeat.final'})
    emit(null)
    emit('lateHeartbeat.final', 'passed')
    emit('lateHeartbeat.startup', 'pending')
    process.exitCode = 1`,
  )
  const result = run('--actions')
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  const { timings, exit } = JSON.parse(result.stdout)
  assert.equal(exit, 1)
  assert.deepEqual(
    timings.map((row: { checkpoint?: unknown }) => row.checkpoint),
    [...steps.map((step) => ({ step })), ...Array(7).fill(undefined)],
  )
})

test('Actions keeps only the three fixed replacement correction waits', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  const steps = [
    'correction.initialGate',
    'correction.correct',
    'correction.finalDecision',
  ]
  writeFileSync(
    join(cwd, 'lint.js'),
    `for (const step of [...${JSON.stringify(steps)}, 'correction.thirdUx', 'correction.correct.fake-secret']) {
      console.log('@nigel/engine:test: nigel-timing', JSON.stringify({id:'-1_2', state:'failed', checkpoint:{step, stage:'requirements_review', run:'queued', attempt:2, payload:'fake-secret'}}))
    }`,
  )
  const result = run('--actions')
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/)
  assert.deepEqual(
    JSON.parse(result.stdout).timings.map(
      (row: { checkpoint?: unknown }) => row.checkpoint,
    ),
    [
      ...steps.map((step) => ({
        step,
        stage: 'requirements_review',
        run: 'queued',
        attempt: 2,
      })),
      undefined,
      undefined,
    ],
  )
})

function proposal(t: TestContext) {
  const { cwd, env, git, revision, commit } = checkout(t)
  const check = (base: string, head: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [resolve('scripts/check-integration.ts'), base, head, ...args],
      { cwd, env, encoding: 'utf8' },
    )
  return { cwd, env, git, revision, commit, check }
}

test('check the pinned head in a clean checkout and keep its evidence', (t) => {
  const { cwd, commit, check, git } = proposal(t)
  const base = commit(
    'lint.js',
    `if (require('node:child_process').spawnSync('git', ['config','--local','check.marker']).status === 0) process.exit(1)`,
  )
  const head = commit(
    'lint.js',
    `require('node:child_process').execFileSync('git', ['config','--local','check.marker','head']); console.log('checked head')`,
  )
  writeFileSync(join(cwd, 'lint.js'), 'process.exit(1)')
  const result = check(base, head, '--json')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const row = JSON.parse(result.stdout)
  assert.equal(row.classification, 'passed')
  assert.equal(row.head, head)
  assert.equal(row.base, base)
  assert.equal(row.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.equal(row.reports.head.revision, head)
  assert.equal(row.reports.base.revision, base)
  assert.equal(row.reports.base.status, 'passed')
  assert.match(
    readFileSync(join(cwd, row.reports.head.evidence), 'utf8'),
    /checked head/,
  )
  assert.equal(git('status', '--porcelain'), 'M lint.js')
})

test('check from a subdirectory without ignoring the log directory', (t) => {
  const { cwd, env, commit } = checkout(t)
  const base = commit('.gitignore', 'node_modules/\n')
  const head = commit('other', 'changed')
  const nested = join(cwd, 'nested')
  mkdirSync(nested)
  const result = spawnSync(
    process.execPath,
    [resolve('scripts/check-integration.ts'), base, head, '--json'],
    { cwd: nested, env, encoding: 'utf8' },
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const row = JSON.parse(result.stdout)
  assert.equal(row.reports.head.revision, head)
  assert.equal(row.reports.base.revision, base)
  assert.match(
    readFileSync(join(nested, row.reports.head.evidence), 'utf8'),
    /full evidence/,
  )
})

test('a passing subset cannot silently drop a required task', (t) => {
  const { cwd, commit, check } = proposal(t)
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  manifest.scripts.typecheck = 'node lint.js'
  const base = commit('package.json', JSON.stringify(manifest))
  delete manifest.scripts.typecheck
  const head = commit('package.json', JSON.stringify(manifest))
  const result = check(base, head, '--json')
  assert.equal(result.status, 1, result.stdout)
  assert.equal(JSON.parse(result.stdout).classification, 'inconclusive')
})

const failure = `console.log('start' + '.'.repeat(5000)); console.log('api.ts(1,3): error TS2322: wrong type'); process.exitCode=1`

test('an unavailable classifier is an infrastructure fault after checks', (t) => {
  const { cwd, env, commit, revision } = checkout(t)
  const head = commit('lint.js', failure)
  for (const name of [
    'check-integration.ts',
    'check-report.ts',
    'checkpoint.ts',
  ])
    copyFileSync(join('scripts', name), join(cwd, name))
  const result = spawnSync(
    process.execPath,
    ['check-integration.ts', revision, head, '--json'],
    { cwd, env, encoding: 'utf8' },
  )
  assert.equal(result.status, 1)
  const row = JSON.parse(result.stdout)
  assert.equal(row.classification, 'infrastructure_error')
  assert.match(row.detail, /classify\.ts/)
  assert.equal(row.retryable, false)
  assert.equal(row.reports.head.status, 'failed')
  assert.equal(row.reports.base.status, 'passed')
})

test('integration keeps locale overrides but drops unrelated environment variables', (t) => {
  const { cwd, env, commit, check } = proposal(t)
  env.LANG = 'en_US.UTF-8'
  env.LC_ALL = 'fr_FR.UTF-8'
  env.LC_TIME = 'de_DE.UTF-8'
  env.LC_UNRELATED = 'unrelated'
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  manifest.scripts.check = `node locale.js && ${manifest.scripts.check}`
  commit('package.json', JSON.stringify(manifest))
  const base = commit(
    'locale.js',
    `console.log('locale', process.env.LC_ALL, process.env.LC_TIME, process.env.LC_UNRELATED)`,
  )
  const head = commit('other', 'change')
  const result = check(base, head, '--json')
  assert.equal(result.status, 0, result.stdout)
  const row = JSON.parse(result.stdout)
  for (const report of [row.reports.head, row.reports.base])
    assert.match(
      readFileSync(join(cwd, report.evidence), 'utf8'),
      /locale fr_FR\.UTF-8 de_DE\.UTF-8 undefined/,
    )
})

test('a regression keeps the failed output and the same failure on base still blocks', (t) => {
  const { cwd, revision, commit, check } = proposal(t)
  const broken = commit('lint.js', failure)
  const result = check(revision, broken, '--json')
  assert.equal(result.status, 1)
  const row = JSON.parse(result.stdout)
  assert.equal(row.classification, 'regression')
  assert.equal(row.reports.base.revision, revision)
  assert.match(row.reports.head.tail, /TS2322/)
  assert.doesNotMatch(row.reports.head.tail, /start\.{10}/)
  assert.match(
    readFileSync(join(cwd, row.reports.head.evidence), 'utf8'),
    /start\.{5000}/,
  )
  const head = commit('other', 'change')
  const human = check(broken, head)
  assert.equal(human.status, 1)
  for (const text of [
    'pre_existing',
    broken,
    head,
    'TS2322',
    'Evidence: .turbo/',
  ])
    assert.ok(human.stdout.includes(text), human.stdout)
})

test('a failure only in combination differs from a Git conflict', (t) => {
  const { cwd, env, revision, git, commit, check } = proposal(t)
  const base = commit('flag', 'enabled')
  git('checkout', '-q', '--detach', revision)
  const head = commit(
    'lint.js',
    `if(require('node:fs').existsSync('flag')) {${failure}}`,
  )
  const combined = check(base, head, '--json')
  assert.equal(combined.status, 1)
  const row = JSON.parse(combined.stdout)
  assert.equal(row.classification, 'integration_conflict', combined.stdout)
  assert.equal(row.tree, git('merge-tree', '--write-tree', base, head))
  assert.equal(row.reports.base.status, 'passed')
  assert.equal(row.reports.head.status, 'passed')
  assert.match(row.reports.integration.tail, /TS2322/)
  // Git may require an explicit path to every bare repository.
  env.HOME = cwd
  writeFileSync(
    join(cwd, '.gitconfig'),
    '[safe]\n  bareRepository = explicit\n',
  )
  const conflict = check(base, commit('flag', 'disabled'), '--json')
  assert.equal(conflict.status, 1)
  assert.equal(
    JSON.parse(conflict.stdout).classification,
    'conflict',
    conflict.stdout,
  )
  assert.equal(JSON.parse(conflict.stdout).tree, null)
  assert.match(JSON.parse(conflict.stdout).detail, /flag/)
})

test('a large Git conflict keeps the full diagnostics and a bounded tail', (t) => {
  const { cwd, git, revision, check } = proposal(t)
  const side = (value: string) => {
    for (let i = 0; i < 2000; i++)
      writeFileSync(join(cwd, `${'a'.repeat(160)}-${i}`), value)
    git('add', '.')
    git('commit', '-qm', value)
    return git('rev-parse', 'HEAD')
  }
  const base = side('one')
  git('checkout', '-q', '--detach', revision)
  const result = check(base, side('two'), '--json')
  assert.equal(result.status, 1)
  const row = JSON.parse(result.stdout)
  assert.equal(row.classification, 'conflict')
  assert.ok(row.detail.length <= 4096)
  assert.match(row.detail, /CONFLICT/)
  const log = readFileSync(join(cwd, row.evidence), 'utf8')
  assert.ok(log.length > 1024 * 1024)
  assert.ok(log.trimEnd().endsWith(row.detail))
})

test('a passing change can restore an unavailable base command', (t) => {
  const { commit, check } = proposal(t)
  const base = commit('lint.js', 'process.exit(127)')
  const head = commit('lint.js', `console.log('restored')`)
  const result = check(base, head, '--json')
  assert.equal(result.status, 0, result.stdout)
  const row = JSON.parse(result.stdout)
  assert.equal(row.classification, 'passed')
  assert.equal(row.reports.base.status, 'infrastructure_error')
  assert.deepEqual(row.reports.base.tasks, row.reports.head.tasks)
})

test('only an explicitly optional selection can be inapplicable', (t) => {
  const { revision, commit, check } = proposal(t)
  const head = commit('other', 'change')
  for (const optional of [false, true]) {
    const result = check(
      revision,
      head,
      '--json',
      '--filter=absent*',
      ...(optional ? ['--optional'] : []),
    )
    assert.equal(result.status, 1)
    assert.ok(result.stdout, result.stderr)
    assert.equal(
      JSON.parse(result.stdout).classification,
      optional ? 'not_applicable' : 'inconclusive',
      result.stdout,
    )
  }
})

test('missing evidence and infrastructure errors do not authorize a retry', (t) => {
  const { revision, commit, check } = proposal(t)
  const head = commit('lint.js', 'process.exit(127)')
  for (const [id, expected] of [
    [head, 'infrastructure_error'],
    ['a'.repeat(40), 'inconclusive'],
  ] as const) {
    const result = check(revision, id, '--json')
    assert.equal(result.status, 1)
    const row = JSON.parse(result.stdout)
    assert.equal(row.classification, expected, result.stdout)
    assert.equal(row.retryable, false)
  }
})

test('compare the first failure with checks of clean revisions', (t) => {
  const { cwd, env, git, run, commit } = checkout(t)
  const report = (status: number) => {
    const result = run('--json')
    assert.equal(result.status, status, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  const classify = (initial: unknown, base: unknown, ...options: string[]) => {
    writeFileSync(join(cwd, '.turbo/initial'), JSON.stringify(initial))
    writeFileSync(join(cwd, '.turbo/base'), JSON.stringify(base))
    const result = spawnSync(
      process.execPath,
      [
        resolve('scripts/classify.ts'),
        '.turbo/initial',
        '.turbo/base',
        '--json',
        ...options,
      ],
      { cwd, env, encoding: 'utf8' },
    )
    assert.equal(result.status, 1)
    assert.ok(result.stdout, result.stderr)
    const row = JSON.parse(result.stdout)
    assert.deepEqual(row.initial, initial)
    assert.deepEqual(row.base, JSON.parse(JSON.stringify(base)))
    return row
  }
  const cli = (...args: Parameters<typeof classify>) =>
    classify(...args).classification
  const compare = (
    initial: CheckReport,
    base: CheckReport,
    rerun?: CheckReport,
  ) => compareReports({ initial, base, rerun }).classification
  const passing = report(0)
  writeFileSync(join(cwd, 'untracked'), '')
  const dirty = report(0)
  assert.equal(dirty.revision, `${passing.revision}-dirty`)
  rmSync(join(cwd, 'untracked'))
  const replay = (log: string, revision = 'b'.repeat(40)): CheckReport => ({
    ...passing,
    revision,
    failedTasks: ['//#lint'],
    ...taskFailure(
      { taskId: '//#lint', directory: '', execution: { exitCode: 1 } },
      log
        .split('\n')
        .map((line) => `//:lint: ${line}`)
        .join('\n'),
      cwd,
    ),
  })
  const spaced =
    '❯ api.test.ts fixtures/example.test.ts (1 test | 1 failed) 10ms\n× saves 7ms\nError: first\n❯ api.test.ts fixtures/example.test.ts:12:5'
  const before = replay(spaced, 'c'.repeat(40))
  assert.equal(
    compare(replay(spaced.replace(':12:5', ':12:6')), before),
    'inconclusive',
  )
  mkdirSync(join(cwd, 'first suite'))
  commit(
    'first suite/api.test.ts',
    `function helper() { throw new Error('expected 20ms') }
test('waits 30ms', () => helper())`,
  )
  const vitest = spawnSync(
    process.execPath,
    [
      resolve('packages/engine/node_modules/vitest/vitest.mjs'),
      'run',
      '--reporter=default',
      '--globals',
      '--no-cache',
    ],
    { cwd, env, encoding: 'utf8' },
  )
  assert.equal(vitest.status, 1, vitest.stdout + vitest.stderr)
  const full = stripVTControlCharacters(`${vitest.stdout}\n${vitest.stderr}`)
  const checkLog = (log: string) => {
    commit(
      'lint.js',
      `console.log(${JSON.stringify(log)}); process.exitCode = 1`,
    )
    return report(1)
  }
  const original = checkLog(full)
  assert.match(original.observed, /^FAIL /)
  assert.equal(cli(original, passing), 'regression')
  const changed = replay(
    full.replace(/❯ helper .*\.test\.ts:\d+:\d+/, (frame) => `${frame}9`),
  )
  assert.equal(compare(changed, original), 'inconclusive')
  assert.equal(
    compare(replay(`${full}\n❯ second suite/api.test.ts:1:27`), passing),
    'inconclusive',
  )
  assert.equal(compare(replay(`${full}\n`), original), 'pre_existing')
  const absolute = replay(
    '❯ /test/api.test.ts (1 test | 1 failed) 7ms\nFAIL /test/api.test.ts > saves\nError: first',
  )
  assert.equal(compare(absolute, passing), 'inconclusive')
  if (process.platform !== 'win32') {
    const mixed = replay(
      '❯ test/api.test.ts (1 test | 1 failed) 7ms\nFAIL test\\api.test.ts > saves\nError: first',
    )
    assert.equal(compare(mixed, passing), 'inconclusive')
  }
  // Exercise the fallback for logs without a FAIL heading using real reporter lines.
  const output = full
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(❯ |× |Error: )/.test(line))
    .join('\n')
  assert.match(output, /❯ helper first suite[\\/]api.test.ts:\d+:\d+/)
  const named = checkLog(output)
  assert.ok(
    readFileSync(join(cwd, named.evidence), 'utf8').includes(
      '❯ helper first suite',
    ),
  )
  mkdirSync(join(cwd, 'helper first suite'))
  commit('helper first suite/api.test.ts', 'another file')
  const ambiguous = replay(output)
  const dotted = output.replace('❯ helper ', '❯ Api.helper ')
  const method = replay(dotted)
  if (process.platform !== 'win32') {
    const backslash = dotted.replaceAll('first suite/', 'first suite\\')
    assert.equal(compare(replay(backslash), passing), 'inconclusive')
  }
  commit('Api.helper first suite', 'not a directory')
  assert.equal(compare(replay(dotted), passing), 'inconclusive')
  const escaped =
    '❯ first suite/../first suite/api.test.ts (1 test | 1 failed) 10ms\n× saves 7ms\nError: first\n❯ first suite/api.test.ts:12:5'
  assert.equal(compare(replay(escaped), passing), 'inconclusive')
  git('reset', '--hard', passing.revision)
  assert.equal(cli(named, passing), 'regression')
  assert.equal(compare(method, passing), 'regression')
  assert.equal(compare(ambiguous, passing), 'inconclusive')
  commit(
    'lint.js',
    `const { existsSync } = require('node:fs')
if (!existsSync('.turbo/pass')) {
  const duration = existsSync('readme') && !existsSync('.turbo/repeat') ? 8 : 7
  const frame = existsSync('.turbo/moved') ? '❯ test/api.test.ts:12:6' : '❯ test/api.test.ts:12:5'
  if (duration === 8) console.log(frame)
  console.log('❯ test/api.test.ts (1 test | 1 failed) 10ms')
  console.log('× waits 30ms ' + duration + 'ms')
  console.log('AssertionError: expected 20ms')
  if (duration === 7) console.log(frame)
  if (existsSync('another')) console.log('❯ other/api.test.ts:12:5')
  process.exitCode = 1
}`,
  )
  const failure = report(1)
  assert.equal(failure.location, 'test/api.test.ts')
  assert.equal(compare(failure, passing), 'regression')
  commit('another', 'different file with the same name')
  assert.equal(compare(report(1), passing), 'inconclusive')
  git('reset', '--hard', failure.revision)
  for (const [file, frame, expected] of [
    ['api.test.ts', 'api.test.tsx', 'inconclusive'],
    ['first suite/api.test.ts', 'first suite/api.test.ts', 'regression'],
    ['first suite/api.test.ts', 'second suite/api.test.ts', 'inconclusive'],
  ]) {
    const log = `❯ test/${file} (1 test | 1 failed) 10ms\n× saves 7ms\nError: first\n❯ test/${frame}:12:5`
    assert.equal(compare(replay(log), passing), expected)
  }
  assert.equal(
    compare(
      replay(
        '❯ test/api.test.ts\n× saves changes\nprogress\nError: first\nError: second',
      ),
      passing,
    ),
    'inconclusive',
  )
  const untimed = replay(
    'test at test/api.test.ts:1:1\n× waits 7ms\nAssertionError: expected 20ms',
  )
  assert.equal(untimed.observed, '× waits 7ms: AssertionError: expected 20ms')
  assert.equal(compare(untimed, passing), 'inconclusive')
  assert.deepEqual(passing.tasks, ['//#lint'])
  assert.equal(passing.conditions.node, process.version)
  assert.equal(
    compare(failure, {
      ...passing,
      conditions: { ...passing.conditions, node: 'v24.12.1-test' },
    }),
    'environment_difference',
  )
  for (const change of [
    { conditions: undefined },
    { conditions: {} },
    { tasks: ['//#test'] },
    { tasks: [] },
    { status: 'incomplete' },
    { reproducer: 'different selection' },
  ])
    assert.equal(compare(failure, { ...passing, ...change }), 'inconclusive')
  assert.equal(cli(failure, dirty), 'inconclusive')
  assert.equal(
    cli(failure, { ...passing, revision: 'a'.repeat(40) }),
    'inconclusive',
  )
  commit('readme', 'another change')
  const later = report(1)
  assert.equal(later.location, 'test/api.test.ts:12:5')
  assert.equal(
    failure.observed,
    '× waits 30ms 7ms: AssertionError: expected 20ms',
  )
  assert.equal(
    later.observed,
    '× waits 30ms 8ms: AssertionError: expected 20ms',
  )
  assert.equal(compare(later, failure), 'pre_existing')
  writeFileSync(join(cwd, '.turbo/repeat'), '')
  const repeat = report(1)
  assert.equal(repeat.observed, failure.observed)
  writeFileSync(join(cwd, '.turbo/retry'), JSON.stringify(repeat))
  assert.equal(cli(later, failure, '--rerun=.turbo/retry'), 'pre_existing')
  writeFileSync(join(cwd, '.turbo/moved'), '')
  const moved = report(1)
  assert.equal(compare(moved, failure), 'inconclusive')
  writeFileSync(join(cwd, '.turbo/retry'), JSON.stringify(moved))
  assert.equal(
    cli(later, failure, '--rerun=.turbo/retry'),
    'inconsistent_rerun',
  )
  commit(
    'api.test.ts',
    `require('node:test').test('waits (30ms)', () => require('node:assert/strict').fail('expected 20ms'))`,
  )
  commit('lint.js', `require('./api.test.ts')`)
  const nodeBase = report(1)
  assert.match(
    nodeBase.observed,
    /^✖ waits \(30ms\)(?: \(\d+(?:\.\d+)?ms\))?: AssertionError \[ERR_ASSERTION\]: expected 20ms$/,
  )
  commit('readme', 'same Node failure')
  const nodeFailure = report(1)
  assert.equal(compare(nodeFailure, nodeBase), 'pre_existing')
  const nodeRetry = report(1)
  assert.equal(compare(nodeFailure, nodeBase, nodeRetry), 'pre_existing')
  for (const timing of ['30ms', '20ms']) {
    const observed = nodeBase.observed.replace(timing, '40ms')
    assert.equal(
      compare(nodeFailure, { ...nodeBase, observed }),
      'inconclusive',
    )
  }
  const recap = replay(
    `✖ waits (30ms) (7ms)\n✖ failing tests:\ntest at ${nodeBase.location}\n✖ waits (30ms)\nAssertionError [ERR_ASSERTION]: expected 20ms`,
  )
  assert.equal(compare(recap, nodeBase), 'pre_existing')
  git('reset', '--hard', later.revision)
  for (const observed of [
    '× waits: AssertionError: expected 20ms',
    '× waits 7ms: Error: example 8ms: AssertionError: expected 20ms',
  ]) {
    assert.equal(
      compare({ ...later, observed }, { ...failure, observed }),
      'inconclusive',
    )
  }
  const heading = (ms: number) =>
    `FAIL test/api.test.ts > waits ${ms}ms: AssertionError: expected 20ms`
  assert.equal(
    compare(
      { ...later, observed: heading(8) },
      { ...failure, observed: heading(7) },
    ),
    'inconclusive',
  )
  for (const timing of ['30ms', '20ms']) {
    const observed = failure.observed.replace(timing, '40ms')
    assert.equal(compare(later, { ...failure, observed }), 'inconclusive')
    assert.equal(
      compare(later, failure, { ...repeat, observed }),
      'inconsistent_rerun',
    )
  }
  for (const change of [
    { location: 'other.ts:1:3' },
    { rule: 'TS1234' },
    { observed: 'another error' },
    { location: null },
    { failedTasks: [] },
  ])
    assert.equal(compare(later, { ...failure, ...change }), 'inconclusive')
  assert.equal(cli(failure, later), 'inconclusive')
  assert.equal(cli(later, failure, '--rerun=.turbo/missing'), 'inconclusive')
  assert.equal(
    compare({ ...later, failedTasks: ['//#lint', '//#test'] }, passing),
    'inconclusive',
  )
  writeFileSync(join(cwd, '.turbo/pass'), '')
  const retry = report(0)
  writeFileSync(join(cwd, '.turbo/retry'), JSON.stringify(retry))
  assert.equal(
    cli(later, passing, '--rerun=.turbo/retry', '--rerun=.turbo/initial'),
    'inconclusive',
  )
  const both = classify(
    later,
    { ...passing, conditions: { ...passing.conditions, locale: 'other' } },
    '--rerun=.turbo/retry',
  )
  assert.equal(both.classification, 'environment_difference')
  assert.equal(both.inconsistentRerun, true)
  assert.equal(compare(later, passing, retry), 'inconsistent_rerun')
  assert.equal(compare(failure, passing, retry), 'inconclusive')

  git('checkout', '-qb', 'left', passing.revision)
  commit(
    'lint.js',
    `if (require('node:fs').existsSync('right')) { console.log('src/api.ts(1,3): error TS2322: both changes'); process.exitCode = 1 }`,
  )
  const left = report(0)
  git('checkout', '-qb', 'right', passing.revision)
  commit('right', 'enabled')
  const right = report(0)
  git('merge', '-qm', 'combine', 'left')
  const merged = report(1)
  assert.equal(cli(merged, right), 'inconclusive')
  const other = '--other=.turbo/left'
  writeFileSync(join(cwd, '.turbo/left'), JSON.stringify(left))
  assert.equal(cli(merged, passing, other), 'inconclusive')
  assert.equal(cli(merged, left, other), 'inconclusive')
  assert.equal(
    compareReports({
      initial: merged,
      base: { ...failure, revision: right.revision },
      other: left,
    }).classification,
    'inconclusive',
  )
  assert.equal(
    compareReports({
      initial: merged,
      base: { ...right, tasks: ['//#test'] },
      other: left,
    }).classification,
    'inconclusive',
  )
  assert.equal(cli(merged, right, other), 'integration_conflict')
  const human = spawnSync(
    process.execPath,
    [resolve('scripts/classify.ts'), '.turbo/initial', '.turbo/base', other],
    { cwd, env, encoding: 'utf8' },
  )
  assert.equal(human.status, 1)
  assert.match(human.stdout, /integration_conflict/)
  for (const row of [merged, right, left])
    assert.ok(human.stdout.includes(`Reproduce at ${row.revision}: pnpm check`))
})

test('a passing check gives both readers the same revision, verdict and local evidence', (t) => {
  const { cwd, env, run, revision } = checkout(t)
  env.GIT_DIR = join(cwd, 'absent', '.git')
  env.GIT_WORK_TREE = join(cwd, 'absent')
  env.GIT_INDEX_FILE = join(cwd, 'absent', 'index')
  const result = run('--json')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const row = JSON.parse(result.stdout)
  assert.equal(row.status, 'passed')
  assert.equal(row.revision, revision)
  assert.equal(row.reproducer, 'pnpm check')
  assert.ok(row.durationMs >= 0)
  assert.match(readFileSync(join(cwd, row.evidence), 'utf8'), /full evidence/)
  const human = run()
  assert.equal(human.status, 0, human.stdout)
  for (const field of [
    revision,
    'passed',
    row.rule,
    'pnpm check',
    '.turbo/',
    'ms',
  ])
    assert.ok(human.stdout.includes(field), human.stdout)
  assert.doesNotMatch(human.stdout, /full evidence/)
})

test('a failing check points to one diagnostic and retains the rest', (t) => {
  const { cwd, run, revision } = checkout(t)
  writeFileSync(
    join(cwd, 'lint.js'),
    `console.error('command not found: example')
console.error('src/api.ts:8:2 lint/style/noVar ━━━')
console.error('  × Use let instead.')
console.error('more evidence')
process.exitCode = 1`,
  )
  const result = run('--json')
  assert.equal(result.status, 1)
  const row = JSON.parse(result.stdout)
  assert.equal(
    row.status,
    'failed',
    result.stdout + readFileSync(join(cwd, row.evidence), 'utf8'),
  )
  assert.equal(row.revision, `${revision}-dirty`)
  assert.equal(row.rule, 'lint/style/noVar')
  assert.equal(row.location, 'src/api.ts:8:2')
  assert.match(row.observed, /Use let instead/)
  assert.match(result.stderr, /lint: .*Use let instead/)
  assert.match(readFileSync(join(cwd, row.evidence), 'utf8'), /more evidence/)
  const human = run()
  assert.equal(human.status, 1)
  for (const field of [
    row.status,
    row.rule,
    row.location,
    row.observed,
    row.reproducer,
  ])
    assert.ok(human.stdout.includes(field), human.stdout)
  assert.doesNotMatch(human.stdout, /more evidence/)
})

test('only an explicitly optional empty selection is not applicable', (t) => {
  const { run } = checkout(t)
  const filter = '--filter=absent*'
  for (const optional of [false, true]) {
    const result = run('--json', filter, ...(optional ? ['--optional'] : []))
    const row = JSON.parse(result.stdout)
    assert.equal(
      row.status,
      optional ? 'not_applicable' : 'incomplete',
      result.stdout,
    )
    assert.equal(result.status, 1)
    assert.equal(
      row.reproducer,
      `node scripts/check-report.ts "${filter}"${optional ? ' --optional' : ''}`,
    )
    assert.match(row.observed, /no tasks/i)
  }
})

test('an unavailable command takes precedence over a rule failure in either order', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  for (const missing of ['lint', 'typecheck']) {
    manifest.scripts.lint = 'exit 1'
    manifest.scripts.typecheck = 'exit 1'
    manifest.scripts[missing] = 'acme-missing-command || exit 1'
    writeFileSync(path, JSON.stringify(manifest))
    const result = run('--json')
    assert.equal(result.status, 1)
    const row = JSON.parse(result.stdout)
    assert.equal(
      row.status,
      'infrastructure_error',
      result.stdout + readFileSync(join(cwd, row.evidence), 'utf8'),
    )
    assert.match(row.observed, /acme-missing-command/)
  }
})

test('a summary distinguishes missing exits, missing commands and ordinary failures', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  for (const [exitCode, status, observed] of [
    [null, 'incomplete', 'api#lint did not complete'],
    [undefined, 'incomplete', 'api#lint did not complete'],
    [9009, 'infrastructure_error', 'api#lint command unavailable'],
    [255, 'failed', 'api#lint exited 255'],
    [0xc0000005, 'failed', 'api#lint exited 3221225477'],
  ] as const) {
    const tasks = [
      { taskId: 'api#lint', directory: '', execution: { exitCode } },
    ]
    writeFileSync(
      join(cwd, 'lint.js'),
      `const fs = require('node:fs')
fs.mkdirSync('.turbo/runs', { recursive: true })
fs.writeFileSync('.turbo/runs/fixture.json', '${JSON.stringify({ tasks })}')
console.log('Summary: .turbo/runs/fixture.json')
process.exitCode = ${exitCode === 255 ? 255 : 1}`,
    )
    const result = run('--json')
    assert.equal(result.status, 1)
    const row = JSON.parse(result.stdout)
    assert.equal(row.status, status, result.stdout)
    assert.equal(row.observed, observed)
  }
})

test('engine type errors outside the package use repository paths', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(
    join(cwd, 'lint.js'),
    `const fs = require('node:fs')
fs.mkdirSync('.turbo/runs', { recursive: true })
const tasks = [{ taskId: 'api#typecheck', directory: 'packages/engine', execution: { exitCode: 1 } }]
fs.writeFileSync('.turbo/runs/types.json', JSON.stringify({ tasks }))
console.log('api:typecheck: ../../scripts/ready.ts(7,3): error TS2322: incompatible type')
console.log('Summary: .turbo/runs/types.json')
process.exitCode = 1`,
  )
  assert.equal(
    JSON.parse(run('--json').stdout).location,
    'scripts/ready.ts:7:3',
  )
})

test('an interrupted task cannot pass or count as a rule violation', (t) => {
  const { cwd, run } = checkout(t)
  writeFileSync(join(cwd, 'lint.js'), `process.exit(130)`)
  const result = run('--json')
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stdout).status, 'incomplete', result.stdout)
})

async function cancelWhenReady(child: ChildProcess, cancel: () => void) {
  assert.ok(child.stdout && child.stderr)
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk
  })
  let ready = false
  createInterface({ input: child.stderr }).on('line', (line) => {
    if (!ready && line === 'lint: FAIL ready') {
      ready = true
      cancel()
    }
  })
  const [code] = await once(child, 'close')
  assert.ok(ready, 'check exited without the ready diagnostic')
  assert.equal(code, 1)
  return JSON.parse(output)
}

const ready = `console.error('lint: FAIL ready')
/* external deadline: fail if the parent never cancels the check */ setTimeout(() => {
  require('node:fs').writeFileSync('expired', 'yes')
  process.exit(9)
}, 5000)`

for (const signal of ['SIGHUP', 'SIGTERM'] as const)
  test(`${signal} reaches the Unix check group`, {
    skip: process.platform === 'win32',
  }, async (t) => {
    const { cwd, env } = checkout(t)
    const path = join(cwd, 'package.json')
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.scripts.check = 'node lint.js'
    writeFileSync(path, JSON.stringify(manifest))
    writeFileSync(
      join(cwd, 'lint.js'),
      `process.on('${signal}', () => {
  require('node:fs').writeFileSync('stopped', 'yes')
  process.exit(1)
})
${ready}`,
    )
    const reporter = spawn(
      process.execPath,
      [resolve('scripts/check-report.ts'), '--json'],
      { cwd, env },
    )
    const row = await cancelWhenReady(reporter, () => reporter.kill(signal))
    assert.equal(row.status, 'incomplete')
    assert.equal(readFileSync(join(cwd, 'stopped'), 'utf8'), 'yes')
  })

test('cancelling integration stops the running task before cleanup', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { cwd, env, revision, commit } = checkout(t)
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  manifest.scripts.check = 'node lint.js'
  commit('package.json', JSON.stringify(manifest))
  const stopped = join(cwd, 'stopped')
  const head = commit(
    'lint.js',
    `process.on('SIGTERM', () => {
  require('node:fs').writeFileSync(${JSON.stringify(stopped)}, process.cwd())
  process.exit(1)
})
${ready}`,
  )
  const wrapper = spawn(
    process.execPath,
    [resolve('scripts/check-integration.ts'), revision, head, '--json'],
    { cwd, env },
  )
  const row = await cancelWhenReady(wrapper, () => wrapper.kill('SIGTERM'))
  assert.equal(row.classification, 'inconclusive')
  assert.equal(row.reports.head.status, 'incomplete')
  assert.equal(row.reports.base, undefined)
  assert.match(
    readFileSync(join(cwd, row.reports.head.evidence), 'utf8'),
    /FAIL ready/,
  )
  const checkoutPath = readFileSync(stopped, 'utf8')
  assert.throws(() => readFileSync(checkoutPath), { code: 'ENOENT' })
})

test('the reporter saves interrupted evidence on a cancellation message', async (t) => {
  const { cwd, env, commit } = checkout(t)
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  manifest.scripts.check = 'node lint.js'
  commit('package.json', JSON.stringify(manifest))
  commit('lint.js', ready)
  const reporter = spawn(
    process.execPath,
    [resolve('scripts/check-report.ts'), '--json'],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  )
  const row = await cancelWhenReady(reporter, () => reporter.send('SIGTERM'))
  assert.equal(row.status, 'incomplete')
  assert.equal(existsSync(join(cwd, 'expired')), false)
  assert.match(readFileSync(join(cwd, row.evidence), 'utf8'), /FAIL ready/)
})

test('the log keeps partial lines on different streams separate', (t) => {
  const { cwd, run } = checkout(t)
  const path = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts.check = 'node lint.js'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(
    join(cwd, 'lint.js'),
    `process.stdout.write('partial output')
process.stderr.write('partial diagnostic')`,
  )
  const row = JSON.parse(run('--json').stdout)
  const log = readFileSync(join(cwd, row.evidence), 'utf8')
  assert.match(log, /^partial output$/m)
  assert.match(log, /^partial diagnostic$/m)
})

test('a broken Turbo configuration reports an infrastructure error', (t) => {
  const { cwd, run } = checkout(t)
  writeFileSync(join(cwd, 'turbo.json'), '{')
  const result = run('--json')
  assert.equal(result.status, 1)
  const row = JSON.parse(result.stdout)
  assert.equal(row.status, 'infrastructure_error')
  assert.match(row.observed, /turbo.json/)
})

test('a test failure names the failed file even when another file passed first', (t) => {
  const { cwd, run } = checkout(t)
  const heading =
    'FAIL  |pure| test\\second.test.ts > keeps the original result'
  const progress = [
    '✓ test/first.test.ts (2 tests)',
    '× keeps the original result',
  ]
  for (const lines of [
    [...progress, heading],
    [heading, ...progress],
  ]) {
    lines.push('', 'AssertionError: expected 3 to equal 4')
    writeFileSync(
      join(cwd, 'lint.js'),
      `console.error(${JSON.stringify(lines.join('\n'))})\nprocess.exitCode = 1`,
    )
    const result = run('--json')
    const row = JSON.parse(result.stdout)
    assert.equal(row.location, 'test/second.test.ts', result.stdout)
    assert.match(row.observed, /keeps the original result/)
    assert.match(row.observed, /expected 3 to equal 4/)
  }
  assert.match(run().stdout, /expected 3 to equal 4/)
})

test('minimal Vitest output keeps the failing file, test and assertion without a FAIL heading', (t) => {
  const { cwd, run } = checkout(t)
  const title = `console.log('❯ |pure| test/sample.test.ts (1 test | 1 failed) 8ms')
console.log('  × keeps the original result 7ms')`
  const error = 'AssertionError: expected 3 to deeply equal 4'
  for (const output of [
    `${title}\nconsole.error('${error}')`,
    `console.log('${error}')\n${title}`,
  ]) {
    writeFileSync(join(cwd, 'lint.js'), `${output}\nprocess.exitCode = 1`)
    const row = JSON.parse(run('--json').stdout)
    assert.equal(row.location, 'test/sample.test.ts')
    assert.match(row.observed, /keeps the original result/)
    assert.match(row.observed, /expected 3 to deeply equal 4/)
  }
})

test('a Node test pairs its repeated failure title with the coded assertion', (t) => {
  const { cwd, run } = checkout(t)
  writeFileSync(
    join(cwd, 'lint.js'),
    `console.log('✖ keeps the original result')
console.log('✖ failing tests:')
console.log('test at scripts\\\\sample.test.ts:8:1')
console.log('✖ keeps the original result')
console.log('  AssertionError [ERR_ASSERTION]: expected the first answer')
process.exitCode = 1`,
  )
  const row = JSON.parse(run('--json').stdout)
  assert.equal(row.location, 'scripts/sample.test.ts:8:1')
  assert.match(row.observed, /keeps the original result/)
  assert.match(row.observed, /expected the first answer/)
  assert.equal(row.comparable, true)
})
