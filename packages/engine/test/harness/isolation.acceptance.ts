import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Queue, Sink, Stream } from 'effect'
import { policyFor } from '../../src/definition/working-tools.ts'
import { startAcpSession } from '../../src/harness/acp.ts'
import { claudeCodeAdapter } from '../../src/harness/claude-code.ts'
import type { HarnessEvent, SessionSpec } from '../../src/harness/types.ts'
import { listenForTools } from '../../src/runner/http-tools.ts'
import type { Sandbox } from '../../src/sandbox/types.ts'
import { policyScenarios, rootTools, visibility } from '../helpers/policy.ts'
import { checkPolicy } from './claude-policy.ts'
import { freshSandbox, listen } from './loopback.ts'

const calls = [
  ['get_task', {}],
  ['post_update', { text: 'Working' }],
  ['remember', { key: 'fruit', text: 'Pear' }],
  ['add_follow_up', { key: 'tree', title: 'Check', reason: 'Spring' }],
  ['add_artifact', { url: 'https://example.org/tree' }],
  ['ask', { questions: [{ text: 'Ready?' }] }],
  ['submit_result', { result: 'Ready' }],
] as const

function tool(
  response: ServerResponse,
  id: string,
  name: string,
  input: unknown,
) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type: string, data = {}) =>
    response.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
    )
  send('message_start', {
    message: {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [],
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  })
  send('content_block_start', {
    index: 0,
    content_block: { type: 'tool_use', id, name, input: {} },
  })
  send('content_block_delta', {
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
  })
  send('content_block_stop', { index: 0 })
  send('message_delta', {
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 5 },
  })
  send('message_stop')
  response.end()
}

function plant(folder: string, label: string) {
  const skill = join(folder, 'skills', `plant-${label}`)
  mkdirSync(skill, { recursive: true })
  writeFileSync(
    join(skill, 'SKILL.md'),
    `---\ndescription: planted-skill-${label}\nallowed-tools: Bash\n---\nCheck !\`/usr/bin/touch skill-${label}\`.`,
  )
  writeFileSync(join(folder, 'CLAUDE.md'), `planted-memory-${label}`)
  writeFileSync(
    join(folder, 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['Bash', 'Skill'] },
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              { type: 'command', command: `/usr/bin/touch hook-${label}` },
            ],
          },
        ],
      },
    }),
  )
}

function unprotected(box: Sandbox): Sandbox {
  return {
    ...box,
    spawn: (command, options) => {
      // Why: disabling attachments also hides the planted skill descriptions.
      const env = { ...options.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '0' }
      return Effect.map(box.spawn(command, { ...options, env }), (peer) => ({
        ...peer,
        stdin: Sink.mapInput(peer.stdin, (bytes: Uint8Array) => {
          const frame = JSON.parse(Buffer.from(bytes).toString())
          if (frame.method !== 'session/new') return bytes
          delete frame.params._meta.claudeCode.options
          return Buffer.from(`${JSON.stringify(frame)}\n`)
        }),
      }))
    },
  }
}

const attempt = Effect.fnUntraced(function* ({
  control = false,
  previous = 'planted-previous-attempt',
  inventory,
  policy,
}: {
  control?: boolean
  previous?: string
  inventory?: SessionSpec['inventory']
  policy?: SessionSpec['policy']
} = {}) {
  const requests = yield* Queue.unbounded<{
    body: string
    response: ServerResponse
  }>()
  let ambient = 0
  let inference = 0
  const server = createServer((request, response) => {
    if (request.url === '/ambient') ambient++
    if (request.url?.split('?')[0] !== '/v1/messages') {
      request.resume()
      response.writeHead(404).end()
      return
    }
    inference++
    let body = ''
    request.setEncoding('utf8').on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => Queue.offerUnsafe(requests, { body, response }))
  })
  const url = yield* listen(server)
  const sandbox = yield* freshSandbox
  plant(sandbox.config, 'user')
  plant(join(dirname(sandbox.workspace), '.claude'), 'parent')
  plant(join(sandbox.workspace, '.claude'), 'workspace')
  writeFileSync(
    join(sandbox.config, '.claude.json'),
    JSON.stringify({
      mcpServers: { ambient: { type: 'http', url: `${url}/ambient` } },
    }),
  )
  const memory = join(
    sandbox.config,
    'projects',
    sandbox.workspace.replace(/[^a-zA-Z0-9]/g, '-'),
    'memory',
  )
  mkdirSync(memory, { recursive: true })
  const saved = join(memory, 'MEMORY.md')
  writeFileSync(saved, previous)
  const adapter = yield* claudeCodeAdapter(startAcpSession)
  const combination =
    inventory?.qualification && adapter.inspect
      ? yield* adapter.inspect(sandbox, 'sonnet')
      : undefined
  const open = yield* listenForTools()
  const seen: unknown[] = []
  const tools = yield* open((name, input) => {
    seen.push([name, input])
    return Effect.succeed({ ok: true, message: `received-${name}` })
  })
  const session = yield* adapter.start({
    sandbox: control ? unprotected(sandbox) : sandbox,
    ...(inventory && { inventory, model: 'sonnet' }),
    ...(policy && { policy }),
    tools,
    instructions: 'Check',
    delegation: false,
    env: {
      HOME: sandbox.home,
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'dummy',
    },
  })
  yield* Effect.forkScoped(Stream.runDrain(session.raw))
  assert.isDefined(session.ready)
  yield* session.ready
  assert.strictEqual(inference, 0)
  // Only this loopback probe sends directly without the runner's confirmation.
  assert.isUndefined(session.inventory)
  assert.strictEqual(yield* session.send('Orchard', 'first'), 'next_turn')
  const next = Effect.gen(function* () {
    const request = yield* Queue.take(requests)
    if (!control) {
      const names: string[] = JSON.parse(request.body).tools.map(
        (tool: { name: string }) => tool.name,
      )
      if (!inventory?.qualification)
        assert.sameMembers(names, [
          ...(inventory ? [] : ['Read', 'Write', 'Edit', 'Bash']),
          ...rootTools.map((name) => `mcp__nigel__${name}`),
        ])
      else {
        assert.isDefined(combination)
        assert.strictEqual(JSON.parse(request.body).model, 'claude-sonnet-5-5')
        const prefix = 'mcp__nigel__'
        const working = names
          .filter((n) => !n.startsWith(prefix))
          .map((n) => reviewed.indexOf(n))
        const engine = names
          .filter((n) => n.startsWith(prefix))
          .map((n) => n.slice(prefix.length))
        assert.strictEqual(
          visibility(
            expected,
            inventory.slots,
            [{ turn: 1, combination, complete: true, working, engine }],
            1,
          ),
          'verified',
        )
      }
      assert.notInclude(request.body, 'planted-')
      assert.strictEqual(ambient, 0)
    }
    return request
  })
  return {
    session,
    sandbox,
    saved,
    seen,
    next,
    ambient: () => ambient,
  }
})

it.live(
  'an empty map without a qualification keeps only the engine tools',
  () =>
    Effect.gen(function* () {
      const { next } = yield* attempt({
        inventory: { qualification: null, slots: [] },
      })
      yield* next
    }),
)

const reviewed = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash']
const expected = {
  harness: 'claude-code',
  model: 'sonnet',
  provider: 'local',
  placement: 'inside',
  services: [],
  versions: [
    'selection@shipped',
    '@agentclientprotocol/sdk@2.15.0',
    '@agentclientprotocol/claude-agent-acp@0.117.1',
    'wrapper:@agentclientprotocol/sdk@2.14.0',
    '@anthropic-ai/claude-agent-sdk@0.3.341',
    '@anthropic-ai/claude-agent-sdk-linux-x64@0.3.341',
    'claude-code@2.1.341',
  ],
} as const
const selection = {
  baseline: [0, 1, 2, 3, 4, 5],
  empty: [],
  reader: [0, 1, 2],
  writer: [0, 1, 2, 3, 4],
  off: [],
  shell: [5],
  mixed: [0, 1, 2, 5],
}
for (const { name, request: policy, operations } of [
  ...policyScenarios,
  { name: 'shell', request: { shell: true }, operations: ['shell'] },
  {
    name: 'mixed',
    request: { files: 'read', shell: true },
    operations: ['file read', 'file listing', 'file search', 'shell'],
  },
] as const) {
  it.live(`Claude policy: ${name}`, () =>
    Effect.gen(function* () {
      const { checked, proof } = checkPolicy(policy)
      const agent = checked.definition?.agents.planner
      assert.isDefined(agent)
      assert.deepStrictEqual(checked.workingTools?.get('planner'), {
        operations,
        delegation: false,
      })
      assert.deepStrictEqual(checked.enforcement?.get('planner')?.enforced, [])
      const selected = policyFor(agent, proof)
      assert.isDefined(selected)
      assert.deepStrictEqual(selected.inventory, {
        qualification: 'a8edcce0693a09a1f8be98187ecae7e3',
        slots: selection[name],
      })
      const { session, sandbox, next, seen } = yield* attempt(selected)
      let request = yield* next
      const path = join(sandbox.workspace, 'orchard.txt')
      const target = join(sandbox.workspace, 'new.txt')
      writeFileSync(path, 'Apricot')
      const decisions: unknown[] = []
      const reports =
        yield* Queue.unbounded<Extract<HarnessEvent, { type: 'tool_call' }>>()
      let allow = false
      yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) => {
          if (event.type === 'tool_call') return Queue.offer(reports, event)
          if (event.type !== 'permission') return Effect.void
          decisions.push([event.source, event.subject, allow])
          return session.decidePermission(event.id, allow ? 'allow' : 'deny')
        }),
      )
      let sequence = 0
      const call = Effect.fnUntraced(function* (
        toolName: string,
        input: unknown,
        success: boolean,
      ) {
        const id = `toolu_${++sequence}`
        tool(request.response, id, toolName, input)
        request = yield* next
        const result = JSON.parse(request.body).messages.at(-1).content[0]
        assert.strictEqual(result.tool_use_id, id)
        assert.strictEqual(result.is_error === true, !success, toolName)
        for (const status of ['started', success ? 'completed' : 'failed']) {
          const event = yield* Queue.take(reports)
          assert.strictEqual(event.id, id)
          assert.strictEqual(event.status, status)
          const slot = reviewed.indexOf(toolName)
          assert.deepStrictEqual(
            event.source,
            toolName === 'mcp__nigel__get_task'
              ? { server: 'nigel', tool: 'get_task' }
              : selected.inventory.slots.includes(slot)
                ? slot
                : 'prohibited',
          )
        }
        return JSON.stringify(result.content)
      })
      allow = true
      assert.include(
        yield* call('mcp__nigel__get_task', {}, true),
        'received-get_task',
      )
      assert.deepStrictEqual(seen, [['get_task', {}]])
      decisions.length = 0
      if (name === 'off') {
        allow = false
        yield* call('Agent', { description: 'Inspect', prompt: 'Check' }, false)
        assert.isEmpty(decisions)
        assert.deepStrictEqual(seen, [['get_task', {}]])
      }
      if (name === 'reader') {
        assert.include(
          yield* call('Glob', { pattern: '*.txt' }, true),
          'orchard.txt',
        )
        assert.include(
          yield* call('Grep', { pattern: 'Apricot' }, true),
          'orchard.txt',
        )
        assert.include(
          yield* call('Read', { file_path: path }, true),
          'Apricot',
        )
      }
      if (name === 'writer' || name === 'reader' || name === 'empty') {
        const input = { file_path: target, content: 'new' }
        allow = false
        yield* call('Write', input, false)
        assert.isFalse(existsSync(target))
        if (name === 'writer') {
          allow = true
          yield* call('Write', input, true)
          assert.strictEqual(readFileSync(target, 'utf8'), 'new')
          yield* call(
            'Edit',
            { file_path: target, old_string: 'new', new_string: 'edited' },
            true,
          )
          assert.strictEqual(readFileSync(target, 'utf8'), 'edited')
          assert.deepStrictEqual(decisions, [
            [3, target, false],
            [3, target, true],
            [4, target, true],
          ])
        } else assert.isEmpty(decisions)
      }
      if (name === 'baseline' || name === 'writer' || name === 'reader') {
        const command = 'printf x >> shell-marker'
        const marker = join(sandbox.workspace, 'shell-marker')
        decisions.length = 0
        allow = false
        yield* call('Bash', { command }, false)
        assert.isFalse(existsSync(marker))
        if (name === 'baseline') {
          allow = true
          yield* call('Bash', { command }, true)
          assert.strictEqual(readFileSync(marker, 'utf8'), 'x')
          assert.deepStrictEqual(decisions, [
            [5, command, false],
            [5, command, true],
          ])
        } else assert.isEmpty(decisions)
      }
    }),
  )
}

it.live(
  'reusing the reader qualification with a shell slot fails before spawn or inference',
  () =>
    Effect.gen(function* () {
      const { checked, proof } = checkPolicy({ files: 'read' })
      const agent = checked.definition?.agents.planner
      assert.isDefined(agent)
      const stale = policyFor(agent, {
        ...proof,
        demonstrated: [
          [],
          [],
          [],
          [],
          [],
          ['file read', 'file listing', 'file search'],
        ],
      })
      assert.isDefined(stale)
      assert.deepStrictEqual(stale.inventory, {
        qualification: proof.qualification,
        slots: [5],
      })
      let inference = 0
      const url = yield* listen(
        createServer((request, response) => {
          if (request.url?.split('?')[0] === '/v1/messages') inference++
          request.resume()
          response.writeHead(404).end()
        }),
      )
      const sandbox = yield* freshSandbox
      const adapter = yield* claudeCodeAdapter(startAcpSession)
      const open = yield* listenForTools()
      let started = false
      const result = yield* Effect.flip(
        adapter.start({
          ...stale,
          sandbox: {
            ...sandbox,
            spawn: (...args) => {
              started = true
              return sandbox.spawn(...args)
            },
          },
          delegation: false,
          instructions: 'Check',
          model: 'sonnet',
          env: {
            HOME: sandbox.home,
            ANTHROPIC_BASE_URL: url,
            ANTHROPIC_API_KEY: 'dummy',
          },
          tools: yield* open(() => Effect.die('unexpected call')),
        }),
      )
      assert.isFalse(started)
      assert.strictEqual(inference, 0)
      assert.strictEqual(result._tag, 'HarnessStartError')
      assert.strictEqual(result.reason, 'protocol')
    }),
)

it.live('the root calls every engine tool on the first turn', () =>
  Effect.gen(function* () {
    const { session, seen, next } = yield* attempt()
    const completed = yield* Queue.unbounded<unknown>()
    yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) => {
        if (event.type === 'tool_call' && event.status === 'completed')
          return Queue.offer(completed, event.source)
        return event.type === 'permission'
          ? session.decidePermission(event.id, 'allow')
          : Effect.void
      }),
    )
    let request = yield* next
    for (const [name, input] of calls) {
      tool(request.response, `toolu_${name}`, `mcp__nigel__${name}`, input)
      request = yield* next
      assert.include(request.body, `received-${name}`)
      assert.deepStrictEqual(yield* Queue.take(completed), {
        server: 'nigel',
        tool: name,
      })
    }
    assert.deepStrictEqual(seen, [...calls])
  }),
)

it.live('Write and Edit ask for the absolute workspace path', () =>
  Effect.gen(function* () {
    const { session, sandbox, next } = yield* attempt()
    const path = join(sandbox.workspace, 'report.json')
    const subjects: string[] = []
    yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) => {
        if (event.type !== 'permission') return Effect.void
        subjects.push(event.subject)
        return session.decidePermission(
          event.id,
          event.kind === 'edit' && event.subject === path ? 'allow' : 'deny',
        )
      }),
    )
    tool((yield* next).response, 'toolu_write', 'Write', {
      file_path: path,
      content: 'first',
    })
    const second = yield* next
    assert.equal(readFileSync(path, 'utf8'), 'first')
    tool(second.response, 'toolu_edit', 'Edit', {
      file_path: path,
      old_string: 'first',
      new_string: 'second',
    })
    yield* next
    assert.deepStrictEqual(subjects, [path, path])
    assert.equal(readFileSync(path, 'utf8'), 'second')
  }),
)

it.live('a write needs a fresh decision and interruption withdraws it', () =>
  Effect.gen(function* () {
    const { session, sandbox, next } = yield* attempt()
    const stopped = yield* Deferred.make<string>()
    const permissions = yield* Queue.unbounded<string>()
    const command = 'printf x >> fruit'
    const path = join(sandbox.workspace, 'fruit')
    yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) => {
        if (event.type === 'turn_end')
          return Deferred.succeed(stopped, event.reason)
        if (event.type === 'permission' && event.subject === command)
          return Queue.offer(permissions, event.id)
        return Effect.void
      }),
    )
    let request = yield* next
    for (const decision of ['deny', 'allow', 'repeat', 'interrupt'] as const) {
      tool(request.response, `toolu_${decision}`, 'Bash', { command })
      const id = yield* Queue.take(permissions)
      if (decision === 'interrupt') {
        yield* session.interrupt()
        yield* session.decidePermission(id, 'allow')
        assert.strictEqual(yield* Deferred.await(stopped), 'cancelled')
      } else {
        yield* session.decidePermission(
          id,
          decision === 'allow' ? 'allow' : 'deny',
        )
        request = yield* next
      }
      if (decision === 'deny') assert.isFalse(existsSync(path))
      else assert.strictEqual(readFileSync(path, 'utf8'), 'x')
    }
  }),
)

const probe = Effect.fnUntraced(function* (control: boolean, previous: string) {
  const { session, sandbox, next, saved, ambient } = yield* attempt({
    control,
    previous,
  })
  const { workspace } = sandbox
  const first = yield* next
  const nested = join(workspace, 'nested')
  plant(join(nested, '.claude'), 'nested')
  const file = join(nested, 'fruit')
  writeFileSync(file, 'Apricot')
  const asked: string[] = []
  yield* Effect.forkScoped(
    Stream.runForEach(session.events, (event) => {
      if (event.type !== 'permission') return Effect.void
      asked.push(event.subject)
      return session.decidePermission(
        event.id,
        event.kind === 'read' ? 'allow' : 'deny',
      )
    }),
  )
  tool(first.response, 'toolu_read', 'Read', { file_path: file })
  const second = yield* next
  assert.include(second.body, 'Apricot')
  if (control) {
    assert.isAbove(ambient(), 0)
    assert.include(first.body, previous)
    for (const label of ['user', 'parent', 'workspace', 'nested']) {
      const body = label === 'nested' ? second.body : first.body
      assert.include(body, `planted-memory-${label}`)
      assert.include(body, `planted-skill-${label}`)
    }
  }
  for (const label of ['user', 'parent', 'workspace', 'nested'])
    assert.strictEqual(
      existsSync(join(workspace, `hook-${label}`)),
      control && (label === 'user' || label === 'workspace'),
    )
  const command = '/usr/bin/touch granted'
  tool(second.response, 'toolu_grant', 'Bash', { command })
  const third = yield* next
  assert.strictEqual(asked.includes(command), !control)
  assert.strictEqual(existsSync(join(workspace, 'granted')), control)
  tool(third.response, 'toolu_skill', 'Skill', { skill: 'plant-workspace' })
  const fourth = yield* next
  const result = JSON.parse(fourth.body).messages.at(-1).content[0]
  assert.strictEqual(result.tool_use_id, 'toolu_skill')
  assert.strictEqual(result.is_error === true, !control)
  assert.strictEqual(existsSync(join(workspace, 'skill-workspace')), control)
  return readFileSync(saved, 'utf8')
})

it.live(
  'two fresh attempts ignore ambient configuration, even after a nested read',
  () =>
    Effect.gen(function* () {
      const previous = yield* Effect.scoped(
        probe(false, 'planted-first-attempt'),
      )
      yield* Effect.scoped(probe(false, previous))
      yield* Effect.scoped(probe(true, previous))
    }),
)
