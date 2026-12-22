import { execFileSync } from 'node:child_process'
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect, vi } from 'vitest'
import { storeSecret } from '../../src/local/secrets.ts'
import { catalogue } from '../../src/runner/catalogue.ts'
import { Admission } from '../../src/runs/admission.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { endAttempt } from '../../src/runs/end.ts'
import { inspectLocalWork } from '../../src/sandbox/local.ts'
import { workPrefix } from '../../src/sandbox/process.ts'
import { Database } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { install, launch } from '../e2e/foreground.ts'
import { listen } from './loopback.ts'

async function project(home: string, url: string) {
  const dir = join(home, 'orchard')
  await mkdir(join(dir, 'agents'), { recursive: true })
  await mkdir(join(dir, 'environments'))
  await writeFile(
    join(dir, 'project.yaml'),
    `schema: v1
name: orchard
process:
  start: pick
  stages:
    pick:
      agent: picker
      prompt: Pick a fruit.
      result: { type: object, properties: { fruit: { type: string } } }
`,
  )
  await writeFile(
    join(dir, 'agents/picker.md'),
    `---
harness: { type: claude-code, model: sonnet, auth: ANTHROPIC_API_KEY }
environment: local
---
Pick one.
`,
  )
  await writeFile(
    join(dir, 'environments/local.yaml'),
    `sandbox: local
env:
  ANTHROPIC_BASE_URL: ${url}
`,
  )
  await storeSecret(join(home, 'data'), 'ANTHROPIC_API_KEY', 'dummy')
}

const endpoint = Effect.gen(function* () {
  const pending: { body: string; response: ServerResponse }[] = []
  const server = createServer((request, response) => {
    if (request.url?.split('?')[0] !== '/v1/messages') {
      request.resume()
      response.writeHead(404).end()
      return
    }
    let body = ''
    request.setEncoding('utf8').on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      // Why: the full task prompt can also trigger a title request.
      if (!JSON.parse(body).tools?.length) return response.writeHead(400).end()
      pending.push({ body, response })
    })
  })
  return {
    url: yield* listen(server),
    pending,
    async next() {
      await expect.poll(() => pending.length, { timeout: 15000 }).toBe(1)
      const request = pending.shift()
      if (!request) throw new Error('Expected an inference')
      assert.sameMembers(
        JSON.parse(request.body).tools.map(
          (tool: { name: string }) => tool.name,
        ),
        [
          'Read',
          'Write',
          'Edit',
          'Bash',
          ...catalogue().map(({ name }) => `mcp__nigel__${name}`),
        ],
      )
      return request
    },
  }
})

function reply(
  response: ServerResponse,
  tool?: { name: string; input: unknown },
) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type: string, fields = {}) =>
    response.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
    )
  send('message_start', {
    message: {
      id: `msg_${tool?.name ?? 'answer'}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [],
      usage: { input_tokens: 11, output_tokens: 0 },
    },
  })
  send('content_block_start', {
    index: 0,
    content_block: tool
      ? { type: 'tool_use', id: 'toolu_pick', name: tool.name, input: {} }
      : { type: 'text', text: '' },
  })
  send('content_block_delta', {
    index: 0,
    delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) }
      : { type: 'text_delta', text: 'Waiting' },
  })
  send('content_block_stop', { index: 0 })
  send('message_delta', {
    delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 5 },
  })
  send('message_stop')
  response.end()
}

// Let Claude choose the process group. The command itself never detaches.
const command = `/bin/sh -c '
echo $$ > ready
i=0
while test -f ready && test $i -lt 400; do
  if test -f challenge && ! test -f answer; then
    echo "$$ $(cat challenge)" > answer
  fi
  i=$((i + 1))
  sleep 0.1
done'`

async function backgroundCommand(workspace: string) {
  const ready = join(workspace, 'ready')
  const pid = await vi.waitFor(async () => {
    const value = Number(await readFile(ready, 'utf8'))
    assert.isAbove(value, 1)
    assert.isTrue(process.kill(value, 0))
    return value
  }, 3000)
  return {
    async challenge() {
      await writeFile(join(workspace, 'draft'), 'after restart')
      await rename(join(workspace, 'draft'), join(workspace, 'challenge'))
      await expect
        .poll(() => readFile(join(workspace, 'answer'), 'utf8'), {
          timeout: 3000,
        })
        .toBe(`${pid} after restart\n`)
    },
    async [Symbol.asyncDispose]() {
      await rm(ready, { force: true })
      await vi.waitFor(
        () => assert.throws(() => process.kill(pid, 0), /ESRCH/),
        3000,
      )
    },
  }
}

async function harnessProcesses(dir: string) {
  const files = (await readdir(dir)).filter((name) =>
    name.startsWith(workPrefix),
  )
  assert.lengthOf(files, 1)
  const { guard } = JSON.parse(
    await readFile(join(dir, String(files[0])), 'utf8'),
  )
  const rows = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,comm='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
  const wrapper = rows.find(([, parent]) => Number(parent) === guard)?.[0]
  assert.isDefined(wrapper)
  const code = rows.find(
    ([, parent, name]) => parent === wrapper && name?.endsWith('claude'),
  )?.[0]
  assert.isDefined(code)
  return [Number(wrapper), Number(code)]
}

const lateReports = Effect.fnUntraced(function* (run: string) {
  const ended = { _tag: 'AttemptRefusedError', why: 'ended' } as const
  const usage = yield* Effect.flip(
    appendEvents({
      run,
      attempt: 1,
      key: 'late',
      events: [
        { type: 'usage', payload: { cost: { usd: 1, source: 'harness' } } },
      ],
    }),
  )
  assert.deepInclude(usage, ended)
  const end = yield* Effect.flip(
    endAttempt({
      run,
      attempt: 1,
      activeMs: 1000,
      outcome: { state: 'succeeded' },
    }),
  )
  assert.deepInclude(end, ended)
})

const idleInput = { model: 'claude-sonnet-5-5', kind: 'input', count: 22 }

function events(history: string, type: string) {
  return history
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === type)
}

it.live.each(['idle', 'inference', 'background'])(
  'Claude runner loss during %s',
  (phase) =>
    Effect.gen(function* () {
      const model = yield* endpoint
      yield* Effect.promise(async () => {
        await using home = await mkdtempDisposable(
          join(await realpath(tmpdir()), 'loss-'),
        )
        await install(home.path)
        await project(home.path, model.url)
        await using owner = await launch(home.path, { grantConsent: true })
        expect(await owner.snapshot()).toMatchObject({ status: 'ready' })
        owner.command(['apply', 'orchard'])
        const { id } = owner.task(
          'create',
          '--project',
          'orchard',
          '--title',
          'Harvest',
        )
        let request = await model.next()
        expect(request.body).toContain('Harvest')
        const { run } = owner.task('show', id)
        const root = join(home.path, 'data', 'workspaces')
        const workspace = join(root, `${run.id}-1`, 'workspace')
        if (phase === 'background')
          reply(request.response, {
            name: 'Bash',
            input: { command, run_in_background: true },
          })
        await using survivor =
          phase === 'background'
            ? await backgroundCommand(workspace)
            : undefined
        if (survivor) {
          request = await model.next()
          expect(request.body).toContain('running in background')
        }
        if (phase === 'idle') {
          reply(request.response, {
            name: 'mcp__nigel__ask',
            input: { questions: [{ text: 'Which tree?' }] },
          })
          request = await model.next()
          reply(request.response)
          // Only the root idle report supplies the turn's per-model counts.
          await expect
            .poll(
              () =>
                events(owner.history(id), 'usage').flatMap(
                  (event) => event.payload.tokens ?? [],
                ),
              { timeout: 5000 },
            )
            .toContainEqual(idleInput)
          expect(owner.task('show', id).state).toBe('waiting')
        }
        const probe = inspectLocalWork(root, `${run.id}-1`)
        expect(await Effect.runPromise(probe)).toEqual({
          groups: 'occupied',
          coverage: 'group_only',
        })
        const processes = await harnessProcesses(join(root, `${run.id}-1`))
        if (phase !== 'idle') expect(request.response.destroyed).toBe(false)
        owner.child.kill('SIGKILL')
        expect(await owner.exit()).toEqual([null, 'SIGKILL'])
        await expect
          .poll(() => Effect.runPromise(probe), { timeout: 3000 })
          .toEqual({ groups: 'absent', coverage: 'group_only' })
        for (const pid of processes)
          assert.throws(() => process.kill(pid, 0), /ESRCH/)
        if (phase !== 'idle')
          await expect.poll(() => request.response.destroyed).toBe(true)
        await using held = await launch(home.path)
        expect(await held.snapshot()).toMatchObject({
          status: 'recovery_required',
        })
        await survivor?.challenge()
        assert.isEmpty(model.pending)
        const before = held.history(id)
        expect(events(before, 'run.spec')).toMatchObject([
          {
            run: run.id,
            attempt: 1,
            payload: {
              delegation: false,
              harness: {
                type: 'claude-code',
                model: 'sonnet',
                versions: expect.arrayContaining(['selection@shipped']),
              },
            },
          },
        ])
        await Effect.runPromise(
          lateReports(run.id).pipe(
            Effect.provideServiceEffect(Database, held.connect),
            Effect.provide([TransactionClock.layer, Admission.trustedLocal]),
            Effect.scoped,
          ),
        )
        expect(held.history(id)).toEqual(before)
        expect(held.task('recovery', id).executions).toMatchObject([
          {
            run: run.id,
            attempt: 1,
            terminationPending: true,
            policy: 'trusted_local',
            inspection: { outcome: 'needs_person', evidence: 'groups_absent' },
          },
        ])
        const folded = await held.checkFold(id)
        if (phase === 'idle') {
          expect(folded?.history.attempts).toMatchObject([
            { outcome: 'paused', coverage: 'partial', source: 'harness' },
          ])
          expect(folded?.history.tokens).toContainEqual(idleInput)
          expect(folded?.history.usd).toBeGreaterThan(0)
          return
        }
        expect(folded?.history).toMatchObject({
          attempts: [{ outcome: 'lost', coverage: 'unknown', source: null }],
          usd: null,
          tokens: [],
        })
      })
    }),
  60000,
)
