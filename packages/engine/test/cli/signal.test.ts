import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { newTask, succeed } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

it.effect(
  'reports evidence only for the inspected opening and verifies the resulting head',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id: task } = yield* createTask(newTask(project))
        const token = 'local-control'
        const port = yield* listenForApi(token, yield* Database, {
          writes: {
            user: alice,
            clock: yield* TransactionClock,
            admission: yield* Admission,
            content: ContentCheck.local(
              Effect.succeed({
                token,
                stored: new Map(),
                declared: [],
                environment: {},
              }),
            ),
          },
        })
        const api = apiClient(port, token)
        const run = (...args: string[]) =>
          Effect.promise(() =>
            invoke(args, {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: token,
              },
            }),
          )
        yield* succeed(task, { plan: 'Go' })
        const original = yield* api.gate(task, 'plan_approval')
        yield* api.decideGate(task, 'plan_approval', {
          digest: original.digest,
          decision: 'approved',
        })
        const pr_url = 'https://example.org/acme/api/pull/7'
        yield* succeed(task, { pr_url })
        yield* succeed(task, { ok: true, exit_code: 0 })
        const { digest } = yield* api.gate(task, 'merged')
        const command = `nigel task signal ${task} merged --digest ${digest}`
        assert.include((yield* run('show', task)).stdout.join('\n'), command)
        const secret = [
          'signal',
          task,
          'merged',
          '--digest',
          digest,
          '--payload',
          JSON.stringify({ [token]: true }),
        ]
        const refused = yield* run(...secret, '--json')
        assert.equal(refused.code, 1)
        assert.deepInclude(JSON.parse(refused.stdout.join('')).error, {
          code: 'secret_in_input',
          field: 'payload',
        })
        const diagnostic = (yield* run(...secret)).stderr.join('')
        assert.include(diagnostic, 'Remove')
        assert.include(diagnostic, 'secret_in_input')
        assert.notInclude(diagnostic, token)
        const payload = {
          pr_url,
          merged: true,
          commit_id: 'abcd',
          checks: [{ name: 'build', ok: true }],
        }
        const report = (opening: string) =>
          run(
            'signal',
            'issue-to-pr#1',
            'merged',
            '--digest',
            opening,
            '--payload',
            JSON.stringify(payload),
          )
        const stale = yield* report(original.digest)
        assert.equal(stale.code, 1)
        assert.include(stale.stderr.join(''), 'digest_mismatch')
        assert.equal((yield* api.gate(task, 'merged')).digest, digest)
        const receipt = yield* report(digest)
        assert.equal(receipt.code, 0, receipt.stderr.join(''))
        assert.deepEqual((yield* api.result(task, 'merged')).value, { payload })
        const { head } = yield* api.task(task)
        const saved = `${head.cursor}:${head.hash}`
        assert.include(receipt.stdout, `  Receipt: ${saved}`)
        assert.include(
          receipt.stdout.join('\n'),
          `nigel task verify ${task} --head ${saved}`,
        )
        assert.include(
          (yield* run('verify', task, '--head', saved)).stdout.join(''),
          'Saved head matches',
        )
      }),
    ),
)

const task = 'tsk_01m904g9m0fparxt416r4hcvvb'
const digest = 'a'.repeat(64)
const args = ['signal', task, 'published', '--json', '--digest', digest]
const head = { task, cursor: 'e7.12345678', hash: 'b'.repeat(64) }

it('distinguishes unreadable input from invalid UTF-8 before submitting', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'signal-'))
  const missing = await invoke([
    ...args,
    '--payload-file',
    join(dir.path, 'missing'),
  ])
  assert.equal(missing.code, 1)
  const { error } = JSON.parse(missing.stdout.join(''))
  assert.equal(error.code, 'read_failed')
  assert.notInclude(error.message, 'UTF-8')
  const invalid = await invoke([...args, '--payload-file', '-'], {
    stdin: Readable.from([Buffer.from([0xff])]),
  })
  assert.equal(invalid.code, 1)
  assert.include(JSON.parse(invalid.stdout.join('')).error.message, 'UTF-8')
})

it('interrupts pending standard input without submitting a signal', async () => {
  for (const [reason, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    const stop = new AbortController()
    const stdin = new Readable({
      read() {
        stop.abort(reason)
      },
    })
    const result = await invoke([...args, '--payload-file', '-'], {
      stdin,
      signal: stop.signal,
    })
    assert.equal(result.code, status)
    assert.equal(JSON.parse(result.stdout.join('')).error.code, 'interrupted')
    assert.deepEqual(result.stderr, [])
  }
})

it('sends file and explicit stdin JSON unchanged and preserves the receipt', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'signal-'))
  const path = join(dir.path, 'evidence.json')
  const payload = { build_id: 34, files: ['a', 'b'], verified: false }
  await writeFile(path, JSON.stringify(payload))
  const writes: unknown[] = []
  await using server = await local(async (req, res) => {
    writes.push([req.method, req.url, JSON.parse(await text(req))])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({ cursor: 'answer', head, masking: { replacements: 1 } }),
    )
  })
  for (const source of [path, '-']) {
    const result = await invoke([...args, '--payload-file', source], {
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: 'local-control' },
      ci: true,
      stdin: Readable.from(['true\n']),
    })
    assert.equal(result.code, 0, result.stdout.join(''))
    assert.deepEqual(result.stderr, [])
    assert.deepEqual(JSON.parse(result.stdout.join('')), {
      id: task,
      gate: 'published',
      cursor: 'answer',
      head,
      masking: { replacements: 1 },
    })
  }
  assert.deepEqual(
    writes,
    [payload, true].map((payload) => [
      'POST',
      `/tasks/${task}/gates/published/signal`,
      { board: 'cli', shown: 'none', digest, payload },
    ]),
  )
})

it('rejects missing, duplicate, competing and malformed inputs before connecting', async () => {
  const env = { NIGEL_URL: 'invalid' }
  const help = await invoke(['signal', '--help', '--json'], { env })
  assert.deepInclude(JSON.parse(help.stdout.join('')), {
    requiredOptions: ['--digest'],
    exactlyOneOf: ['--payload', '--payload-file'],
  })
  for (const argv of [
    args,
    ['signal', task, 'bad gate', '--help', '--json'],
    ['signal', '--digest', 'short', '--version', '--json'],
    ['signal', '--payload', '{}', '--payload-file', '-', '--help', '--json'],
    [...args.slice(0, 4), '--payload', 'true'],
    [...args, '--payload', '{}', '--payload-file', '-'],
    [...args, '--payload', '1', '--payload', '2'],
    [...args, '--payload', '{'],
    [...args, '--payload-file', '-'],
  ]) {
    const result = await invoke(argv, { env, stdin: Readable.from(['bad']) })
    assert.equal(result.code, 2)
    assert.equal(JSON.parse(result.stdout.join('')).error.code, 'usage')
    assert.deepEqual(result.stderr, [])
  }
})

it('keeps a recorded refusal distinct from a lost write reply without replay', async () => {
  let requests = 0
  const committed = { type: 'gate.refused', cursor: 'e3.12345678' }
  await using server = await local(async (req, res) => {
    await text(req)
    if (++requests === 1) {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            code: 'not_open',
            message: 'Gate answer refused.',
            committed,
          },
        }),
      )
    } else res.destroy()
  })
  const run = () =>
    invoke([...args, '--payload', '{}'], {
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: 'local-control' },
    })
  const refused = await run()
  assert.equal(refused.code, 1)
  assert.deepInclude(JSON.parse(refused.stdout.join('')).error, {
    code: 'not_open',
    committed,
  })
  const lost = await run()
  assert.equal(lost.code, 1)
  const { error } = JSON.parse(lost.stdout.join(''))
  assert.equal(error.code, 'outcome_unknown')
  assert.include(error.message, `nigel task tail ${task}`)
  assert.equal(requests, 2)
})
