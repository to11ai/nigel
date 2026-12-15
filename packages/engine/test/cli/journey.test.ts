import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, open, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import type { Step } from '../../src/harness/fake.ts'
import { Admission } from '../../src/runs/admission.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { fixtures } from '../helpers/fixtures.ts'
import { alice, withStore } from '../helpers/store.ts'
import { local } from './task.ts'

const bin = fileURLToPath(new URL('../../bin/nigel.mjs', import.meta.url))
const token = 'local-control'

async function command(
  url: string,
  args: string[],
  status = 0,
  output?: string,
) {
  await using file = output ? await open(output, 'wx') : undefined
  const child = spawn(process.execPath, [bin, ...args], {
    env: { NIGEL_URL: url, NIGEL_TOKEN: token, CI: '1' },
    stdio: ['ignore', file?.fd ?? 'pipe', 'pipe'],
    timeout: 15000,
    killSignal: 'SIGKILL',
  })
  assert.isNotNull(child.stderr)
  const [[code], stdout, stderr] = await Promise.all([
    once(child, 'close'),
    child.stdout ? text(child.stdout) : '',
    text(child.stderr),
  ])
  const result = {
    stdout: output ? await readFile(output, 'utf8') : stdout,
    stderr,
  }
  assert.equal(code, status, `${args.join(' ')}\n${result.stdout}\n${stderr}`)
  return result
}

function draft(greeting: string): Step[] {
  const path = 'greeting.txt'
  return [
    { type: 'write', path, text: greeting },
    { type: 'call', name: 'add_artifact', args: { path } },
    { type: 'call', name: 'submit_result', args: { result: { greeting } } },
  ]
}

async function disconnect(
  url: string,
  id: string,
  verb: 'reject' | 'approve',
  digest: string,
) {
  const writes: string[] = []
  await using dir = await mkdtempDisposable(join(tmpdir(), 'decision-'))
  const output = join(dir.path, 'stdout')
  let beforeError: string | undefined
  await using proxy = await local(async (req, res) => {
    if (req.url?.includes('/stream')) {
      // Why a regular file: Node writes to it synchronously. Separate pipes can deliver stderr first.
      beforeError ??= await readFile(output, 'utf8')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('id: bad\ndata: {}\n\n')
      return
    }
    const write = req.method === 'POST'
    if (write) writes.push(req.url ?? '')
    const reply = await fetch(`${url}${req.url}`, {
      method: req.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: write ? await text(req) : undefined,
    })
    // Drop only the reply: the API has already committed the rejection.
    const body = await reply.text()
    if (write && verb === 'reject') return res.destroy()
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(body)
  })
  const result = await command(
    proxy.url,
    ['task', verb, id, 'review', '--digest', digest, '-f'],
    1,
    output,
  )
  assert.deepEqual(writes, [`/tasks/${id}/gates/review/decision`])
  assert.equal(beforeError !== undefined, verb === 'approve', result.stderr)
  return { ...result, beforeError: beforeError ?? '' }
}

it.effect(
  'publishes the reviewed revision and verifies the receipt through the executable',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const blobs = memoryBlobs()
        const port = yield* listenForApi(token, app, {
          blobs,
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
        const url = `http://127.0.0.1:${port}`
        const run = (...args: string[]) =>
          Effect.promise(async () => {
            const { stdout, stderr } = await command(url, args)
            assert.equal(stderr, '')
            assert.notInclude(stdout, '\x1b')
            return stdout
          })
        const json = (...args: string[]) =>
          run('task', ...args, '--json').pipe(Effect.map((s) => JSON.parse(s)))
        assert.include(
          yield* run('apply', join(fixtures, 'publication')),
          'publication',
        )
        const { id } = yield* json(
          'create',
          '--project',
          'publication',
          '--title',
          'Publish a greeting',
        )
        assert.match(id, /^tsk_/)
        const api = apiClient(port, token)
        const greeting = 'Hello, Alice!\n'
        const turns: Step[][] = [
          [
            {
              type: 'call',
              name: 'ask',
              args: { questions: [{ text: 'Who should I greet?' }] },
            },
          ],
          draft('Hello!\n'),
          draft(greeting),
        ]
        const { sessions } = yield* runWithFakes(() => turns.shift() ?? [], {
          blobs,
        })
        const waiting = untilTask(id, (task) => task.state === 'waiting')
        yield* waiting
        const [question] = (yield* json('show', id)).questions
        assert.equal(question.text, 'Who should I greet?')
        assert.include(
          yield* run('task', 'answer', id, String(question.number), 'Alice'),
          'Answered',
        )
        yield* waiting
        assert.include(sessions[0]?.messages[1] ?? '', 'Alice')
        const inspect = ['approval', 'show', id, 'review']
        const first = yield* json(...inspect)
        assert.deepEqual(first.subject, { greeting: 'Hello!\n' })
        const [original] = (yield* json('show', id)).files
        const lost = yield* Effect.promise(() =>
          disconnect(url, id, 'reject', first.digest),
        )
        assert.include(lost.stderr, 'outcome_unknown')
        assert.equal(lost.stdout, '')
        yield* waiting
        const current = yield* json(...inspect)
        assert.notEqual(current.digest, first.digest)
        assert.deepEqual(current.subject, { greeting })
        const review = yield* run('task', ...inspect)
        assert.include(review, `Digest: ${current.digest}`)
        assert.include(review, '  │ Hello, Alice!')
        const [file] = (yield* json('show', id)).files
        assert.equal(file.path, 'greeting.txt')
        assert.equal(original.path, file.path)
        assert.notEqual(original.cursor, file.cursor)
        yield* Effect.promise(async () => {
          await using dir = await mkdtempDisposable(join(tmpdir(), 'review-'))
          // Both revisions share a path. A download by latest path would return the wrong first greeting.
          for (const [cursor, subject] of [
            [original.cursor, first.subject],
            [file.cursor, current.subject],
          ]) {
            const destination = join(dir.path, cursor)
            const download = await command(url, [
              'task',
              'download',
              id,
              '--cursor',
              cursor,
              '-o',
              destination,
              '--json',
            ])
            assert.equal(download.stderr, '')
            assert.deepInclude(JSON.parse(download.stdout), {
              cursor,
              verified: true,
            })
            assert.deepEqual(
              await readFile(destination),
              Buffer.from(subject.greeting),
            )
          }
        })
        const stale = yield* Effect.promise(() =>
          command(
            url,
            ['task', 'approve', id, 'review', '--digest', first.digest],
            1,
          ),
        )
        assert.include(stale.stderr, 'digest_mismatch')
        assert.equal((yield* api.gate(id, 'review')).digest, current.digest)
        const broken = yield* Effect.promise(() =>
          disconnect(url, id, 'approve', current.digest),
        )
        const task = yield* api.task(id)
        assert.include(broken.beforeError, `Approved review for ${id}`)
        assert.include(
          broken.beforeError,
          `Receipt: ${task.head.cursor}:${task.head.hash}`,
        )
        assert.include(broken.stderr, 'Watch failed')
        assert.notMatch(broken.stderr, /outcome_unknown|task approve/)
        assert.include(
          broken.stderr,
          `nigel task tail ${id} -f --after ${task.head.cursor}`,
        )
        const [gate] = (yield* json('show', id)).gates
        assert.equal(gate.gate, 'published')
        const { head } = yield* json(
          'signal',
          id,
          'published',
          '--digest',
          gate.digest,
          '--payload',
          '{"published":true}',
        )
        assert.deepInclude(yield* json('wait', id), { state: 'finished', head })
        const resumed = yield* run(
          'task',
          'tail',
          id,
          '-f',
          '--after',
          task.head.cursor,
        )
        assert.include(resumed, 'task.finished')
        assert.deepInclude(
          yield* json('verify', id, '--head', `${head.cursor}:${head.hash}`),
          { fits: true, headMatches: true },
        )
        const events = yield* readThread(app, id)
        expect(
          events
            .filter((e) => e.type === 'gate.answered')
            .map((e) => e.payload),
        ).toMatchObject([
          { gate: 'review', state: 'rejected' },
          { gate: 'review', state: 'approved' },
          { gate: 'published', state: 'received' },
        ])
        assert.equal((yield* api.task(id)).head.cursor, head.cursor)
      }),
    ),
  90000,
)
