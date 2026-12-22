import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Scheduler } from 'effect'
import { policyFor } from '../../src/definition/working-tools.ts'
import { startAcpSession } from '../../src/harness/acp.ts'
import {
  claudeCodeAdapter,
  claudeCodeForAcceptance,
  claudeInstallationProblem,
} from '../../src/harness/claude-code.ts'
import { claudeWorkingTools } from '../../src/harness/claude-tools.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { HarnessAdapters } from '../../src/runner/plugins.ts'
import type { Dispatch } from '../../src/runs/admission.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { checkPolicy } from './claude-policy.ts'
import { qualification, qualificationCalls } from './loopback.ts'

it.effect.each([{ extra: true }, { files: {} }])(
  'only the corrected read after %j releases steering and gets the nonce',
  (malformed) =>
    Effect.gen(function* () {
      const fixture = yield* qualificationCalls('suffix')
      assert.deepStrictEqual(yield* fixture.call('get_task', malformed), {
        ok: false,
        fault: 'arguments',
        message: 'get_task takes {} or a continuation cursor in files.after',
      })
      assert.isFalse(yield* Deferred.isDone(fixture.started))
      assert.isFalse(yield* Deferred.isDone(fixture.release))
      const beforeRead = fixture.value
      assert.isUndefined(beforeRead)
      assert.isEmpty(fixture.calls)
      const read = yield* Effect.forkChild(fixture.call('get_task', {}))
      yield* Deferred.await(fixture.started)
      const beforeRelease = fixture.value
      assert.isUndefined(beforeRelease)
      yield* Deferred.succeed(fixture.release, undefined)
      const reply = yield* Fiber.join(read)
      const value = fixture.value
      assert.isDefined(value)
      assert.deepStrictEqual(reply, { ok: true, message: value })
      const input = { result: `${value}:suffix` }
      assert.deepStrictEqual(yield* fixture.call('submit_result', input), {
        ok: true,
        message: 'Received',
      })
      assert.deepStrictEqual(fixture.refused, ['get_task'])
      assert.deepStrictEqual(fixture.calls, [
        ['get_task', {}],
        ['submit_result', input],
      ])
      assert.isFalse(fixture.invalid)
    }),
)

it.effect.each(['wrong nonce', 'missing suffix', 'wrong suffix'])(
  'a %s permanently fails qualification',
  (fault) =>
    Effect.gen(function* () {
      const fixture = yield* qualificationCalls('suffix')
      yield* Deferred.succeed(fixture.release, undefined)
      yield* fixture.call('get_task', {})
      const value = fixture.value
      assert.isDefined(value)
      const result =
        fault === 'wrong nonce'
          ? 'wrong:suffix'
          : fault === 'missing suffix'
            ? value
            : `${value}:wrong`
      assert.isFalse((yield* fixture.call('submit_result', { result })).ok)
      assert.isTrue(fixture.invalid)
      const correct = { result: `${value}:suffix` }
      assert.isFalse((yield* fixture.call('submit_result', correct)).ok)
      assert.deepStrictEqual(fixture.calls, [['get_task', {}]])
    }),
)

it.effect('overlapping malformed reads permanently fail qualification', () =>
  Effect.gen(function* () {
    const fixture = yield* qualificationCalls()
    yield* Effect.all(
      [
        fixture.call('get_task', { extra: true }),
        fixture.call('get_task', { extra: true }),
      ],
      { concurrency: 2 },
    )
    assert.deepStrictEqual(fixture.refused, ['get_task'])
    assert.isTrue(fixture.invalid)
    assert.isFalse((yield* fixture.call('get_task', {})).ok)
    assert.isUndefined(fixture.value)
    assert.isFalse(yield* Deferred.isDone(fixture.started))
  }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
)

it.effect('qualification refuses cursors and mixed fields even first', () =>
  Effect.gen(function* () {
    for (const input of [
      { files: { after: 'cursor' } },
      { files: { after: null } },
      { files: { extra: true } },
      { files: {}, extra: true },
      { files: { after: 'cursor' }, extra: true },
    ]) {
      const fixture = yield* qualificationCalls()
      assert.isFalse((yield* fixture.call('get_task', input)).ok)
      assert.isTrue(fixture.invalid)
      assert.isEmpty(fixture.refused)
      assert.isFalse((yield* fixture.call('get_task', {})).ok)
      assert.isUndefined(fixture.value)
      assert.isFalse(yield* Deferred.isDone(fixture.started))
    }
  }),
)

it.effect.each([{ extra: true }, { files: {} }])(
  'qualification permits no second refusal, cursor or early submission after %j',
  (malformed) =>
    Effect.gen(function* () {
      for (const [name, input] of [
        ['get_task', { extra: true }],
        ['get_task', { files: {} }],
        ['get_task', { files: { after: 'cursor' } }],
        ['submit_result', { result: 'early' }],
      ] as const) {
        const fixture = yield* qualificationCalls()
        yield* fixture.call('get_task', malformed)
        assert.isFalse((yield* fixture.call(name, input)).ok)
        assert.isTrue(fixture.invalid)
        assert.isFalse((yield* fixture.call('get_task', {})).ok)
        assert.isUndefined(fixture.value)
        assert.isFalse(yield* Deferred.isDone(fixture.started))
        assert.deepStrictEqual(fixture.refused, ['get_task'])
      }
    }),
)

it('qualification forwards only the loopback origin and dummy key', () => {
  const env = {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:49152',
    NIGEL_LIVE_ANTHROPIC_API_KEY: 'dummy',
    NIGEL_LIVE_CLAUDE_MODEL: 'sonnet',
    HOME: '/ambient',
    UNRELATED: 'private',
  }
  assert.deepStrictEqual(qualification(env), {
    model: 'sonnet',
    env: {
      ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
      ANTHROPIC_API_KEY: 'dummy',
    },
  })
  for (const origin of [
    undefined,
    'https://api.anthropic.com',
    'http://localhost:1234',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:80@external.example',
    'http://user@127.0.0.1:80',
    ...['/', '/path', '?query', '#fragment', '\n'].map(
      (suffix) => env.ANTHROPIC_BASE_URL + suffix,
    ),
  ])
    assert.throws(
      () => qualification({ ...env, ANTHROPIC_BASE_URL: origin }),
      /loopback/,
    )
  for (const change of [
    { NIGEL_LIVE_CLAUDE_MODEL: undefined },
    { NIGEL_LIVE_CLAUDE_MODEL: ' ' },
    { NIGEL_LIVE_ANTHROPIC_API_KEY: undefined },
    { NIGEL_LIVE_ANTHROPIC_API_KEY: 'other' },
    { ANTHROPIC_API_KEY: 'other' },
    { ANTHROPIC_AUTH_TOKEN: 'other' },
    { CLAUDE_CODE_OAUTH_TOKEN: 'other' },
  ])
    assert.throws(() => qualification({ ...env, ...change }), /dummy/)
})

const directory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(realpathSync(tmpdir()), 'nigel-'))),
  (root) => Effect.sync(() => rmSync(root, { recursive: true })),
)

const client = '@agentclientprotocol/sdk'
const wrapper = '@agentclientprotocol/claude-agent-acp'
const sdk = '@anthropic-ai/claude-agent-sdk'
const musl =
  process.platform === 'linux' &&
  !Reflect.get(process.report.getReport(), 'header').glibcVersionRuntime
const native = `${sdk}-${process.platform}-${process.arch}${musl ? '-musl' : ''}`
const binary = process.platform === 'win32' ? 'claude.exe' : 'claude'

function install(root: string, name: string, version: string, fields = {}) {
  const path = join(root, 'node_modules', name)
  mkdirSync(path, { recursive: true })
  writeFileSync(
    join(path, 'package.json'),
    JSON.stringify({ name, version, ...fields }),
  )
  writeFileSync(join(path, 'index.js'), '')
  return path
}

const fixture = Effect.gen(function* () {
  const root = yield* directory
  install(root, client, '2.15.0', {
    exports: { './experimental/v2': './index.js' },
  })
  const agent = install(root, wrapper, '0.117.1', {
    bin: { 'claude-agent-acp': 'agent.js' },
  })
  writeFileSync(join(agent, 'agent.js'), '')
  install(agent, client, '2.14.0', {
    exports: { './experimental/v2': './index.js' },
  })
  const library = install(agent, sdk, '0.3.341', {
    claudeCodeVersion: '2.1.341',
  })
  const executable = join(install(library, native, '0.3.341'), binary)
  writeFileSync(executable, 'fixture', { mode: 0o755 })
  return { root, agent, library, executable }
})

it.effect(
  'offline inspection distinguishes missing packages from mismatched pins',
  () =>
    Effect.gen(function* () {
      const { root, agent, executable } = yield* fixture
      assert.isUndefined(yield* claudeInstallationProblem(root))
      install(root, wrapper, '0.117.2', {
        bin: { 'claude-agent-acp': 'agent.js' },
      })
      assert.include(
        (yield* claudeInstallationProblem(root)) ?? '',
        `${wrapper}@0.117.2`,
      )
      renameSync(executable, join(agent, 'missing'))
      assert.include(
        (yield* claudeInstallationProblem(root)) ?? '',
        'missing or unreadable',
      )
    }),
)

const spec = Effect.gen(function* () {
  const provider = yield* fakeSandboxProvider({ name: 'fake' })
  return {
    sandbox: yield* provider.create({ id: 'session' }),
    instructions: 'Check',
    delegation: false,
    env: {},
    tools: {
      address: 'http://localhost',
      token: 'test',
      tools: [],
      connected: Effect.never,
      call: () => Effect.die('unexpected call'),
    },
  }
})

it.effect(
  'a missing installation refuses only Claude work and advertises no invented versions',
  () =>
    Effect.gen(function* () {
      const claude = yield* claudeCodeAdapter(
        () => Effect.die('unexpected start'),
        yield* directory,
      )
      const fake = yield* fakeHarnessAdapter({ script: () => [] })
      const adapters = yield* HarnessAdapters.fromList([claude, fake])
      assert.deepStrictEqual(adapters.harnesses, {})
      const input = yield* spec
      const launch: Dispatch = (_, start) => start()
      yield* (yield* adapters.get('fake')).start(launch, input)
      const error = yield* Effect.flip(
        (yield* adapters.get('claude-code')).start(launch, input),
      )
      if (error._tag !== 'HarnessStartError') assert.fail(error.message)
      assert.strictEqual(error.reason, 'harness_version')
      assert.include(error.message, 'Install')
      assert.include(
        error.message,
        '@agentclientprotocol/claude-agent-acp@0.117.1',
      )
    }),
)

it.effect(
  'a claim distinguishes both ACP libraries and starts the checked local command',
  () =>
    Effect.gen(function* () {
      const { root, agent, executable } = yield* fixture
      const input = yield* spec
      const fake = yield* fakeHarnessAdapter({ script: () => [] })
      const claude = yield* claudeCodeAdapter((installation, session) => {
        assert.deepStrictEqual(installation, {
          command: [process.execPath, join(agent, 'agent.js')],
          executable,
          wrapperVersion: '0.117.1',
        })
        assert.strictEqual(session, input)
        return fake.start(session)
      }, root)
      const adapters = yield* HarnessAdapters.fromList([claude])
      assert.deepStrictEqual(adapters.harnesses['claude-code'], [
        'selection@shipped',
        '@agentclientprotocol/sdk@2.15.0',
        '@agentclientprotocol/claude-agent-acp@0.117.1',
        'wrapper:@agentclientprotocol/sdk@2.14.0',
        '@anthropic-ai/claude-agent-sdk@0.3.341',
        `${native}@0.3.341`,
        'claude-code@2.1.341',
      ])
      yield* claude.start(input)
    }),
)

it.effect(
  'only the tested model and installation qualify without starting a session',
  () =>
    Effect.gen(function* () {
      const { root, executable } = yield* fixture
      const adapter = yield* claudeCodeAdapter(
        () => Effect.die('unexpected start'),
        root,
      )
      const { sandbox } = yield* spec
      assert.isDefined(adapter.versions)
      assert.isDefined(adapter.inspect)
      assert.isUndefined(yield* adapter.inspect(sandbox, 'small'))
      assert.isUndefined(yield* adapter.inspect(sandbox, undefined))
      const combination = yield* adapter.inspect(sandbox, 'sonnet')
      if (native === `${sdk}-linux-x64`)
        assert.deepStrictEqual(combination, {
          harness: 'claude-code',
          versions: adapter.versions,
          model: 'sonnet',
          provider: 'local',
          placement: 'inside',
          services: [],
        })
      else assert.isUndefined(combination)
      rmSync(executable)
      assert.isUndefined(yield* adapter.inspect(sandbox, 'sonnet'))
    }),
)

it.effect(
  'refuses unknown or partial inventories and changed conditions before spawn',
  () =>
    Effect.gen(function* () {
      const { root } = yield* fixture
      const adapter = yield* claudeCodeAdapter(startAcpSession, root)
      const input = yield* spec
      const proof = claudeWorkingTools('desk')
      const { qualification } = proof
      const selected = policyFor({ capabilities: { files: 'read' } }, proof)
      assert.isDefined(selected)
      for (const change of [
        { inventory: { qualification: '0'.repeat(32), slots: [0, 1, 2] } },
        ...[[0, 1], [3], [0, 1, 2, 6], [1, 0, 2], [0, 1, 2, 2]].map(
          (slots) => ({ inventory: { qualification, slots } }),
        ),
        { delegation: true },
        { model: 'other' },
        ...['ANTHROPIC_DEFAULT_SONNET_MODEL', 'MAX_THINKING_TOKENS'].map(
          (key) => ({ env: { [key]: '0' } }),
        ),
      ]) {
        const fault = yield* Effect.flip(
          adapter.start({ ...input, model: 'sonnet', ...selected, ...change }),
        )
        assert.strictEqual(fault._tag, 'HarnessStartError')
        assert.strictEqual(fault.reason, 'protocol')
      }
    }),
)

it('the pinned policy refuses web tools, required delegation and local enforcement offline', () => {
  for (const [request, code] of [
    [{ web: 'fetch' }, 'operation_unavailable'],
    [{ web: 'search' }, 'operation_unavailable'],
    [{ delegation: 'required' }, 'delegation_unavailable'],
    [{ files: 'read', enforcement: 'required' }, 'enforcement_gap'],
  ] as const) {
    const { checked } = checkPolicy(request)
    assert.isFalse(checked.ok)
    assert.deepStrictEqual(
      checked.problems.filter((p) => p.level === 'error').map((p) => p.code),
      [code],
    )
  }
})

it.effect('follows the wrapper link to its own pnpm dependencies', () =>
  Effect.gen(function* () {
    const { root, agent } = yield* fixture
    const modules = join(
      root,
      'node_modules',
      '.pnpm',
      'wrapper',
      'node_modules',
    )
    const target = join(modules, wrapper)
    mkdirSync(join(root, 'node_modules', '.pnpm', 'wrapper'), {
      recursive: true,
    })
    renameSync(join(agent, 'node_modules'), modules)
    renameSync(agent, target)
    symlinkSync(target, agent, 'junction')
    const fake = yield* fakeHarnessAdapter({ script: () => [] })
    const claude = yield* claudeCodeAdapter((installation, session) => {
      assert.strictEqual(installation.command[1], join(target, 'agent.js'))
      return fake.start(session)
    }, root)
    yield* claude.start(yield* spec)
  }),
)

it.effect(
  'never substitutes a JavaScript module for a missing native executable',
  () =>
    Effect.gen(function* () {
      const { root, executable } = yield* fixture
      renameSync(executable, `${executable}.js`)
      const adapter = yield* claudeCodeAdapter(
        () => Effect.die('unexpected start'),
        root,
      )
      assert.strictEqual(
        (yield* Effect.flip(adapter.start(yield* spec))).reason,
        'harness_version',
      )
    }),
)

it.effect.each([
  'client',
  'wrapper',
  'peer',
  'sdk',
  'code',
  'platform',
  'missing executable',
  'missing bin',
  'invalid version',
])('refuses %s drift before spawning', (part) =>
  Effect.gen(function* () {
    const { root, agent, library, executable } = yield* fixture
    const before = yield* claudeCodeAdapter(
      () => Effect.die('unexpected start'),
      root,
    )
    switch (part) {
      case 'client':
        install(root, client, '2.14.0', {
          exports: { './experimental/v2': './index.js' },
        })
        break
      case 'wrapper':
        install(root, wrapper, '0.118.0', {
          bin: { 'claude-agent-acp': 'agent.js' },
        })
        break
      case 'peer':
        install(agent, client, '2.15.0', {
          exports: { './experimental/v2': './index.js' },
        })
        break
      case 'sdk':
        install(agent, sdk, '0.3.342', { claudeCodeVersion: '2.1.341' })
        break
      case 'code':
        install(agent, sdk, '0.3.341', { claudeCodeVersion: '2.1.342' })
        break
      case 'platform':
        install(library, native, '0.3.342')
        break
      case 'missing executable':
        rmSync(executable)
        break
      case 'missing bin':
        rmSync(join(agent, 'agent.js'))
        break
      case 'invalid version':
        install(library, native, 'x\0')
        break
    }
    const after = yield* claudeCodeAdapter(
      () => Effect.die('unexpected start'),
      root,
    )
    if (part === 'code')
      assert.include(after.versions ?? [], 'claude-code@2.1.342')
    if (part === 'platform') {
      const { harnesses } = yield* HarnessAdapters.fromList([after])
      assert.include(harnesses['claude-code'] ?? [], `${native}@0.3.342`)
      assert.notDeepEqual(harnesses['claude-code'], before.versions)
    }
    for (const adapter of [before, after]) {
      assert.isDefined(adapter.inspect)
      assert.isUndefined(
        yield* adapter.inspect((yield* spec).sandbox, 'sonnet'),
      )
      const error = yield* Effect.flip(adapter.start(yield* spec))
      assert.strictEqual(error.reason, 'harness_version')
      assert.include(error.message, 'Install')
    }
  }),
)

it.effect(
  'only the acceptance adapter takes an exact operator selection without inherited capabilities',
  () =>
    Effect.gen(function* () {
      const { root } = yield* fixture
      const selected = yield* fixture
      install(selected.root, wrapper, '0.118.0', {
        bin: { 'claude-agent-acp': 'agent.js' },
      })
      const fake = yield* fakeHarnessAdapter({ script: () => [] })
      const candidate = yield* claudeCodeForAcceptance(
        (installation, input) => {
          assert.strictEqual(installation.wrapperVersion, '0.118.0')
          assert.strictEqual(installation.executable, selected.executable)
          return fake.start(input)
        },
        {
          root: selected.root,
          wrapper: '0.118.0',
          wrapperClient: '2.14.0',
          sdk: '0.3.341',
          code: '2.1.341',
        },
        root,
      )
      assert.include(candidate.versions ?? [], 'selection@operator-acceptance')
      assert.include(candidate.versions ?? [], `${wrapper}@0.118.0`)
      assert.isFalse(Object.values(candidate.capabilities).some(Boolean))
      assert.isDefined(candidate.inspect)
      assert.isUndefined(
        yield* candidate.inspect((yield* spec).sandbox, 'sonnet'),
      )
      const rejected = yield* Effect.flip(
        candidate.start({
          ...(yield* spec),
          model: 'sonnet',
          inventory: {
            qualification: claudeWorkingTools('desk').qualification,
            slots: [0, 1, 2],
          },
        }),
      )
      assert.strictEqual(rejected._tag, 'HarnessStartError')
      assert.strictEqual(rejected.reason, 'protocol')
      yield* candidate.start(yield* spec)
      const normal = yield* claudeCodeAdapter(
        () => Effect.die('unexpected start'),
        selected.root,
      )
      assert.strictEqual(
        (yield* Effect.flip(normal.start(yield* spec))).reason,
        'harness_version',
      )
    }),
)
