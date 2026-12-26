import { ok } from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  approve,
  eventsOf,
  newTask,
  readOpenGate,
  reject,
} from '../helpers/engine.ts'
import { claim, report, submit } from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { outputOf, runCommand } from './command.ts'
import { factoryFixture } from './fixture.ts'

const root = resolve(import.meta.dirname, '../../../..')
const base = 'abcdef0123456789abcdef0123456789abcdef01'
const factory = readDefinitionDir(resolve(root, '.nigel'), { root }).pipe(
  Effect.flatMap((files) => applyFiles(files)),
)

it.effect(
  'a small bug still needs a reproduction and security assessment',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* factory
        yield* createTask(
          newTask(project, { title: 'Fix the default timeout' }),
        )
        const attempt = yield* claim({ providers: ['local'] })
        assert.isDefined(attempt)
        const bug = { kind: 'bug', small: true, base }
        const reproduction =
          'With no timeout set, the timer fires after 5s instead of 10s.'
        for (const incomplete of [
          { ...bug, security: false },
          { ...bug, reproduction },
        ]) {
          assert.deepInclude(yield* submit(attempt, incomplete), {
            ok: false,
            fault: 'result_invalid',
          })
        }
        assert.isTrue(
          (yield* submit(attempt, { ...bug, reproduction, security: false }))
            .ok,
        )
        yield* report(attempt, { state: 'succeeded' })
      }),
    ),
)

const next = Effect.fnUntraced(function* (stage: string) {
  const attempt = yield* claim({ providers: ['local'] })
  assert.isDefined(attempt, stage)
  assert.strictEqual(attempt.stage, stage)
  return attempt
})

const handIn = Effect.fnUntraced(function* (
  stage: string,
  result: unknown,
  revision = base,
) {
  const attempt = yield* next(stage)
  if (stage === 'plan' || stage === 'plan_review') {
    assert.strictEqual(
      attempt.spec.variables.find(({ name }) => name === 'BASE_COMMIT')?.value,
      revision,
    )
  }
  assert.isTrue((yield* submit(attempt, result)).ok)
  yield* report(attempt, { state: 'succeeded' })
})

const identifyPlan = Effect.fnUntraced(function* (
  plan: number,
  approval: number,
) {
  const attempt = yield* next('plan_identity')
  const { spec, task } = attempt
  ok(spec.kind === 'action')
  const cwd = mkdtempSync(join(tmpdir(), 'plan-'))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => rmSync(cwd, { recursive: true, force: true })),
  )
  outputOf('sh', ['-ec', spec.command], {
    cwd,
    env: Object.fromEntries(
      spec.variables.map(({ name, value }) => [name, value]),
    ),
  })
  const path = 'plan-identity.json'
  const bytes = readFileSync(join(cwd, path))
  assert.deepStrictEqual(JSON.parse(bytes.toString()), { plan, approval })
  const digest = yield* memoryBlobs().put(task, Stream.succeed(bytes))
  yield* report(attempt, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0 },
    files: [{ path, size: bytes.length, digest }],
  })
  return { cwd, digest }
})

it.effect('only the current reviewed plan can be approved', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* factory
      const { id: task } = yield* createTask(newTask(project))
      yield* handIn('triage', {
        kind: 'change',
        small: false,
        security: false,
        base,
      })
      const plan = {
        steps: ['Add GET /health'],
        files: ['routes.ts'],
        tests: ['Expect 200'],
        risks: ['Conflicting route'],
      }
      const gate = 'plan_approval'
      yield* handIn('plan', plan)
      yield* handIn('plan_review', { findings: [] })
      yield* identifyPlan(1, 1)
      const first = yield* readOpenGate(task, gate)
      assert.deepInclude(first.subject, { result: plan })
      yield* reject(task, gate, 'Check the body too.')
      const revised = { ...plan, tests: ['Expect 200 and an empty body'] }
      yield* handIn('plan', revised)
      yield* handIn('plan_review', { findings: [] })
      yield* identifyPlan(2, 2)
      const current = yield* readOpenGate(task, gate)
      assert.deepInclude(current.subject, { result: revised })
      assert.deepInclude(
        yield* decideGate({
          task,
          gate,
          decision: 'approved',
          digest: first.digest,
          writer: 'person',
          actor: alice,
          board: 'api',
          shown: 'client',
        }),
        { refused: 'digest_mismatch' },
      )
      assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
    }),
  ),
)

const taskBranch = Effect.gen(function* () {
  const repo = mkdtempSync(join(tmpdir(), 'factory-'))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => rmSync(repo, { recursive: true, force: true })),
  )
  const env = {
    PATH: process.env.PATH,
    HOME: repo,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/to11ai/nigel.git',
  }
  const git = (...args: string[]) =>
    outputOf('git', args, { cwd: repo, env }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  const write = (path: string, text: string) =>
    writeFileSync(join(repo, path), text)
  const commit = (path: string, text: string) => {
    write(path, text)
    git('add', path)
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  mkdirSync(join(repo, 'scripts'))
  write('package.json', '{}')
  write('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n")
  write('unchanged.ts', 'const link = verifyExpiry(value)')
  const unusual = 'a\tb\nc.ts'
  write(unusual, 'verifyExpiry(input)')
  if (process.platform === 'linux') {
    const name = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([255])])
    writeFileSync(name, 'verifyBytes(input)')
  }
  write('identity.json', 'existing identity')
  write('change.patch', 'existing patch')
  for (const file of [
    'scripts/factory-review.ts',
    'scripts/review-source.ts',
    'scripts/review.ts',
    'scripts/review-prompts',
    'scripts/verification-inputs.ts',
    'scripts/affected-graph.ts',
    'packages/engine/test/guards/source.ts',
    'scripts/measure.ts',
    'scripts/measure.json',
    'scripts/evaluations.ts',
  ]) {
    cpSync(join(root, file), join(repo, file), { recursive: true })
  }
  // Stand in for the nested check suite, with a tail beyond the prompt's result preview.
  write(
    'scripts/check-integration.ts',
    `
      const [base, head, flag] = process.argv.slice(2)
      if (flag !== '--json') throw Error('expected JSON')
      const { execFileSync } = require('node:child_process')
      const git = (...args) =>
        /* external deadline: stop stalled Git inside the check */ execFileSync('git', args, {
          timeout: 3000, killSignal: 'SIGKILL', encoding: 'utf8',
        })
      const tree = git('merge-tree', '--write-tree', base, head).trim()
      const failed = git('show', head + ':README.md') === 'broken'
      const reports = failed ? {head: {tail: 'x'.repeat(3000) + 'FAIL spelling'}} : {}
      console.log(JSON.stringify({base, head, tree, reports, classification: failed ? 'regression' : 'passed'}))
      process.exitCode = failed ? 1 : 0
    `,
  )
  git('add', '-A')
  git('commit', '-qm', 'base')
  const revision = git('rev-parse', 'HEAD')
  const { project } = yield* factory
  const { id: task } = yield* createTask(newTask(project))
  yield* handIn('triage', {
    kind: 'change',
    small: true,
    security: false,
    base: revision,
  })
  git('checkout', '-qb', `task/${task}`)
  const workspace = Effect.fnUntraced(function* (stage: string) {
    const attempt = yield* next(stage)
    const { spec } = attempt
    if (stage !== 'implement') assert.isEmpty(spec.secrets)
    const cwd = mkdtempSync(join(repo, 'workspace-'))
    const result = join(cwd, 'result.json')
    const files = join(cwd, 'inputs')
    if (stage === 'standards_review') {
      mkdirSync(files)
      writeFileSync(join(files, 'standards-handoff.json'), 'Earlier answer')
    }
    const options = {
      cwd,
      env: {
        ...env,
        ...Object.fromEntries(
          spec.variables.map(({ name, value }) => [name, value]),
        ),
        NIGEL_FILES: files,
        NIGEL_RESULT_FILE: result,
      },
    }
    const start = runCommand(
      'sh',
      [
        '-ec',
        [...spec.environment.setup, ...spec.environment.start].join('\n'),
      ],
      options,
    )
    return { attempt, options, result, start }
  })
  const action = Effect.fnUntraced(function* (
    stage: string,
    head: string,
    expectedBase = revision,
  ) {
    const { attempt, options, result, start } = yield* workspace(stage)
    const { spec } = attempt
    ok(spec.kind === 'action')
    assert.strictEqual(start.status, 0, start.stderr)
    const run = runCommand('sh', ['-c', spec.command], options)
    const file = JSON.parse(readFileSync(result, 'utf8'))
    assert.deepInclude(file, { base: expectedBase, head })
    if (file.classification === 'regression')
      assert.include(run.stdout, 'FAIL spelling')
    if (run.stdout)
      yield* appendEvents({
        run: attempt.run,
        attempt: attempt.attempt,
        key: 'output',
        events: [
          {
            type: 'action.output',
            payload: {
              command: spec.command,
              stream: 'out',
              text: run.stdout,
            },
          },
        ],
      })
    yield* report(attempt, {
      state: 'succeeded',
      result: { ok: run.status === 0, exit_code: run.status, file },
    })
    return file
  })
  return { repo, env, git, commit, revision, task, workspace, action, unusual }
})

describe('on a task branch', () => {
  const onBranch = factoryFixture(taskBranch)
  it.effect(
    'a regression reaches the builder and each new head gets its own measurement',
    () =>
      onBranch(({ commit, action }) =>
        Effect.gen(function* () {
          const first = yield* next('implement')
          ok(first.spec.kind === 'agent')
          assert.deepStrictEqual(
            first.spec.skills.map((skill) => skill.name),
            ['implement', 'tdd'],
          )
          const permissions = first.spec.permissions
          assert.deepStrictEqual(permissions.at(-1), {
            kind: '*',
            match: '*',
            decision: 'deny',
          })
          const edits = permissions.filter(
            (rule) => rule.kind === 'edit' || rule.kind === '*',
          )
          assert.deepStrictEqual(edits.slice(0, 3), [
            { kind: '*', match: '*.git/*', decision: 'deny' },
            { kind: '*', match: '*../*', decision: 'deny' },
            { kind: 'edit', match: '/*', decision: 'deny' },
          ])
          const commands = first.spec.permissions.filter(
            (rule) => rule.kind === 'execute' || rule.kind === '*',
          )
          const allowed = commands
            .filter((rule) => rule.decision === 'allow')
            .map((rule) => rule.match)
          assert.isFalse(allowed.some((command) => command.includes('*')))
          const clean = 'env -u FACTORY_PUSH_TOKEN -u ANTHROPIC_API_KEY'
          for (const command of allowed) {
            if (command.includes('pnpm'))
              assert.isTrue(command.startsWith(`${clean} pnpm `))
          }
          assert.includeMembers(allowed, [
            `${clean} pnpm check`,
            `${clean} pnpm check && ${clean} git commit -F .amp/in/nigel-message`,
            'env -u ANTHROPIC_API_KEY git push origin HEAD:refs/heads/task/$NIGEL_TASK_ID',
          ])
          assert.isFalse((yield* submit(first, { head: 'main' })).ok)
          const broken = commit('README.md', 'broken')
          assert.isTrue((yield* submit(first, { head: broken })).ok)
          yield* report(first, { state: 'succeeded' })
          yield* action('check', broken)
          const second = yield* next('implement')
          ok(second.spec.kind === 'agent')
          assert.include(second.spec.prompt, 'FAIL spelling')
          const small = commit('README.md', 'Correct spelling')
          assert.isTrue((yield* submit(second, { head: small })).ok)
          yield* report(second, { state: 'succeeded' })
          yield* action('check', small)
          assert.deepInclude(yield* action('measure', small), {
            small: true,
            additions: 1,
          })
          assert.deepInclude(yield* action('evaluate', small), {
            status: 'skipped',
          })
        }),
      ),
  )

  it.effect(
    'each specialist gets the base checkout and refuses an unexpected head',
    () =>
      onBranch(({ repo, env, commit, revision, task }) =>
        Effect.gen(function* () {
          // Why: definition cases replace setup and start with successful commands.
          const { environment } = (yield* next('implement')).spec
          const broken = commit('README.md', 'broken')
          const small = commit('README.md', 'Correct spelling')
          for (const role of [
            'adversarial',
            'ux',
            'comment',
            'ci_security',
            'integrity',
          ]) {
            const stage = `prepare_${role}`
            const cwd = mkdtempSync(join(repo, 'workspace-'))
            const options = {
              cwd,
              env: {
                ...env,
                NIGEL_STAGE: stage,
                NIGEL_TASK_ID: task,
                BASE_COMMIT: revision,
                HEAD_COMMIT: small,
              },
            }
            const start = runCommand(
              'sh',
              ['-ec', [...environment.setup, ...environment.start].join('\n')],
              options,
            )
            assert.strictEqual(start.status, 0, `${stage}: ${start.stderr}`)
            assert.equal(
              outputOf(
                'git',
                ['rev-parse', 'HEAD', 'FETCH_HEAD'],
                options,
              ).trim(),
              `${revision}\n${small}`,
            )
            options.env.HEAD_COMMIT = broken
            assert.notStrictEqual(
              runCommand('sh', ['-ec', environment.start.join('\n')], options)
                .status,
              0,
            )
          }
        }),
      ),
  )

  it.effect(
    'a correction uses the checked base and refuses an unexpected task head',
    () =>
      onBranch(({ repo, env, git, commit, task, workspace }) =>
        Effect.gen(function* () {
          const builder = yield* next('implement')
          commit('README.md', 'Correct spelling')
          git('checkout', '-q', 'main')
          const drift = commit('other.md', 'Unrelated addition')
          commit('later.md', 'After the check')
          const { variables, environment } = builder.spec
          const { setup, start } = environment
          const prepare = (base: string) => {
            const cwd = mkdtempSync(join(repo, 'correction-'))
            const result = runCommand(
              'sh',
              ['-ec', [...setup, ...start].join('\n')],
              {
                cwd,
                env: {
                  ...env,
                  ...Object.fromEntries(
                    variables.map(({ name, value }) => [name, value]),
                  ),
                  BASE_COMMIT: base,
                },
              },
            )
            return { cwd, ...result }
          }
          const correction = prepare(drift)
          assert.equal(correction.status, 0, correction.stderr)
          assert.isTrue(existsSync(join(correction.cwd, 'other.md')))
          assert.isFalse(existsSync(join(correction.cwd, 'later.md')))
          commit('package.json', '{"name":"main"}')
          git('checkout', '-q', `task/${task}`)
          const head = commit('package.json', '{"name":"task"}')
          const conflict = prepare('origin/main')
          assert.equal(conflict.status, 1)
          assert.include(
            conflict.stderr,
            'Resolve dependency conflicts on the task branch',
          )
          assert.isTrue((yield* submit(builder, { head })).ok)
          yield* report(builder, { state: 'succeeded' })
          const unexpected = commit('README.md', 'Unexpected branch update')
          // Why: a check after a move starts from origin/main, not the triage base.
          yield* moveTask({
            task,
            stage: 'check',
            writer: 'person',
            actor: alice,
          })
          const stale = yield* workspace('check')
          assert.notEqual(stale.start.status, 0)
          assert.equal(
            outputOf('git', ['rev-parse', 'FETCH_HEAD'], stale.options).trim(),
            unexpected,
          )
        }),
      ),
  )
})

const correctedBranch = Effect.gen(function* () {
  const branch = yield* taskBranch
  const { commit, action } = branch
  const broken = commit('README.md', 'broken')
  yield* handIn('implement', { head: broken })
  yield* action('check', broken)
  const small = commit('README.md', 'Correct spelling')
  yield* handIn('implement', { head: small })
  yield* action('check', small)
  yield* action('measure', small)
  yield* action('evaluate', small)
  return { ...branch, small }
})

describe('after a corrected regression', () => {
  const review = factoryFixture(correctedBranch)
  it.effect(
    'reviewers get only the corrected head and returning to the builder measures the next one',
    () =>
      review(({ commit, revision, task, workspace, action, unusual, small }) =>
        Effect.gen(function* () {
          const { attempt, options, start } =
            yield* workspace('standards_review')
          assert.strictEqual(start.status, 0, start.stderr)
          ok(attempt.spec.kind === 'agent')
          assert.deepStrictEqual(
            attempt.spec.skills.map((s) => s.name),
            ['code-review'],
          )
          const read = (path: string) =>
            readFileSync(join(options.cwd, path), 'utf8')
          assert.isFalse(existsSync(join(options.cwd, 'base/.git')))
          assert.isFalse(
            existsSync(join(options.env.NIGEL_FILES, 'standards-handoff.json')),
          )
          assert.isFalse(existsSync(join(options.cwd, 'handoff.json')))
          assert.isFalse(existsSync(join(options.cwd, 'base/README.md')))
          assert.equal(read('base/identity.json'), 'existing identity')
          assert.equal(read('base/change.patch'), 'existing patch')
          const brief = JSON.parse(read('brief.json'))
          assert.equal(brief.promptVersion, revision)
          assert.equal(brief.settingsVersion, revision)
          assert.equal(
            brief.role,
            read('base/scripts/review-prompts/standards_review.md'),
          )
          assert.deepStrictEqual(brief.riskPaths, [])
          const paths = read('paths.txt')
            .split('\n')
            .map((row) => JSON.parse(row))
          const references = read('references/ve.txt').split('\n')
          for (const tree of ['base', 'candidate']) {
            for (const path of ['unchanged.ts', unusual]) {
              const row = paths.find((r) => r.tree === tree && r.path === path)
              assert.isDefined(row)
              assert.include(references, `verifyExpiry\t${row.file}`)
              assert.equal(read(row.file), read(`base/${path}`))
            }
            if (process.platform === 'linux') {
              const row = paths.find(
                (r) => r.tree === tree && r.pathHex === 'ff',
              )
              assert.isDefined(row)
              assert.include(references, `verifyBytes\t${row.file}`)
              assert.equal(read(row.file), 'verifyBytes(input)')
            }
          }
          assert.include(read('base/unchanged.ts'), 'verifyExpiry(value)')
          assert.include(read('change.patch'), '+Correct spelling')
          assert.deepStrictEqual(JSON.parse(read('identity.json')), {
            version: 2,
            source: 'standards_review',
            approval: task,
            base: revision,
            mergeBase: revision,
            head: small,
            promptVersion: revision,
            entry: 1,
            round: 2,
          })
          yield* report(attempt, { state: 'failed', reason: 'timeout' })
          yield* moveTask({
            task,
            stage: 'requirements_review',
            writer: 'person',
            actor: alice,
          })
          const stale = yield* workspace('requirements_review')
          assert.notStrictEqual(stale.start.status, 0)
          assert.isFalse(existsSync(join(stale.options.cwd, 'identity.json')))
          yield* report(stale.attempt, {
            state: 'failed',
            reason: 'setup_failed',
          })
          yield* moveTask({
            task,
            stage: 'implement',
            writer: 'person',
            actor: alice,
          })
          const large = commit('README.md', 'line\n'.repeat(41))
          yield* handIn('implement', { head: large })
          assert.deepInclude(yield* action('check', large), {
            entry: 3,
            round: 1,
          })
          const measured = yield* action('measure', large)
          assert.deepInclude(measured, {
            small: false,
            security: false,
            additions: 41,
          })
          assert.deepStrictEqual(
            (yield* readOpenGate(task, 'no_plan')).subject,
            {
              ...measured,
              ok: true,
              exit_code: 0,
            },
          )
          yield* reject(task, 'no_plan')
          assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
            type: 'task.needs_decision',
            payload: { stage: 'no_plan', reason: 'stopped' },
          })
          assert.isUndefined(yield* claim({ providers: ['local'] }))
        }),
      ),
  )
})

const incompleteEvaluation = Effect.gen(function* () {
  const branch = yield* taskBranch
  const { repo, git, commit, revision, task, workspace, action } = branch
  const large = commit('README.md', 'line\n'.repeat(41))
  yield* handIn('implement', { head: large })
  yield* action('check', large)
  yield* action('measure', large)
  yield* reject(task, 'no_plan')
  yield* moveTask({ task, stage: 'plan', writer: 'person', actor: alice })
  yield* handIn(
    'plan',
    {
      steps: ['Revise guidance'],
      files: ['AGENTS.md'],
      tests: ['Check links'],
      risks: ['Broken links'],
    },
    revision,
  )
  yield* handIn('plan_review', { findings: [] }, revision)
  const identity = yield* identifyPlan(1, 1)
  yield* approve(task, 'plan_approval')
  const receipt = yield* workspace('approved_plan')
  ok(receipt.attempt.spec.kind === 'action')
  assert.equal(receipt.attempt.spec.files[0]?.digest, identity.digest)
  outputOf('sh', ['-ec', receipt.attempt.spec.command], {
    ...receipt.options,
    env: { ...receipt.options.env, NIGEL_FILES: identity.cwd },
  })
  const file = JSON.parse(readFileSync(receipt.result, 'utf8'))
  assert.deepStrictEqual(file, { plan: 1, approval: 1 })
  yield* report(receipt.attempt, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0, file },
  })
  writeFileSync(join(repo, 'README.md'), 'Correct spelling')
  git('add', 'README.md')
  const sensitive = commit('AGENTS.md', 'Check links')
  yield* handIn('implement', { head: sensitive })
  yield* action('check', sensitive)
  assert.deepInclude(yield* action('measure', sensitive), {
    small: false,
    security: true,
  })
  assert.deepInclude(yield* action('evaluate', sensitive), {
    status: 'incomplete',
  })
  assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
    type: 'task.needs_decision',
    payload: { stage: 'evaluate', reason: 'stopped' },
  })
  return { ...branch, sensitive }
})

describe('after an incomplete evaluation', () => {
  const correct = factoryFixture(incompleteEvaluation)
  it.effect(
    'a resolved conflict is checked and measured again when main moves on',
    () =>
      correct(({ repo, git, commit, task, workspace, action, sensitive }) =>
        Effect.gen(function* () {
          git('checkout', '-q', 'main')
          mkdirSync(join(repo, 'lib'))
          commit('lib/package.json', '{"name":"lib"}')
          commit('package.json', '{"dependencies":{"lib":"link:./lib"}}')
          commit(
            'pnpm-lock.yaml',
            `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      lib:
        specifier: link:./lib
        version: link:lib
`,
          )
          const advanced = commit('README.md', 'Other spelling')
          yield* moveTask({
            task,
            stage: 'implement',
            writer: 'person',
            actor: alice,
            comment: 'Resolve the spelling conflict.',
          })
          const builder = yield* workspace('implement')
          assert.equal(builder.start.status, 0, builder.start.stderr)
          const local = (...args: string[]) =>
            outputOf('git', args, builder.options).trim()
          assert.equal(local('rev-parse', 'HEAD'), sensitive)
          assert.equal(
            local('diff', '--name-only', '--diff-filter=U'),
            'README.md',
          )
          assert.equal(local('rev-parse', 'MERGE_HEAD'), advanced)
          assert.isTrue(
            existsSync(
              join(builder.options.cwd, 'node_modules/lib/package.json'),
            ),
          )
          writeFileSync(
            join(builder.options.cwd, 'README.md'),
            'Resolved spelling',
          )
          local('add', 'README.md')
          local('commit', '-qm', 'Resolve spelling')
          local('push', '-q', 'origin', `HEAD:refs/heads/task/${task}`)
          const resolved = local('rev-parse', 'HEAD')
          assert.isTrue((yield* submit(builder.attempt, { head: resolved })).ok)
          yield* report(builder.attempt, { state: 'succeeded' })
          yield* action('check', resolved, advanced)
          assert.deepInclude(yield* action('measure', resolved, advanced), {
            mergeBase: advanced,
          })
          const drift = commit('other.md', 'Unrelated addition')
          yield* moveTask({
            task,
            stage: 'check',
            writer: 'person',
            actor: alice,
          })
          const integration = yield* action('check', resolved, drift)
          git('checkout', resolved, '--', 'README.md', 'AGENTS.md')
          assert.equal(integration.tree, git('write-tree'))
          assert.deepInclude(yield* action('measure', resolved, drift), {
            mergeBase: advanced,
          })
        }),
      ),
  )
})
