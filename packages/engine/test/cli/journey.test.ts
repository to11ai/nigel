import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, open, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { assert, expect, it } from '@effect/vitest'
import { Clock, Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import type { Step } from '../../src/harness/fake.ts'
import { inProcess } from '../../src/runner/api.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import { defaults } from '../../src/store/defaults.ts'
import { TaskState } from '../../src/store/task.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { applyProcess, newTask, queuedRun } from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { fixtures } from '../helpers/fixtures.ts'
import { awaiting } from '../helpers/receipts.ts'
import { claimed, report } from '../helpers/runner.ts'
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
  const child = /* external deadline: kill a stalled CLI command */ spawn(
    process.execPath,
    [bin, ...args],
    {
      env: { NIGEL_URL: url, NIGEL_TOKEN: token, CI: '1' },
      stdio: ['ignore', file?.fd ?? 'pipe', 'pipe'],
      timeout: 15000,
      killSignal: 'SIGKILL',
    },
  )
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

it.effect(
  'downloads both versions of a binary after their workspaces disappear',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      artifacts: [{ file: clip.bin }]
    replace:
      needs: record
      run: replace
      environment: docker-node
      artifacts: [{ file: clip.bin }]
`)
        const { id } = yield* createTask(newTask(project))
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'retained-'))),
          (dir) => Effect.promise(() => dir.remove()),
        )
        const root = join(dir.path, 'store')
        const provider = yield* localSandboxProvider({
          root: join(dir.path, 'boxes'),
        })
        const versions = [
          Buffer.alloc(256 * 1024 + 7, Buffer.from([0, 255, 128, 42])),
          Buffer.alloc(0),
        ]
        for (const bytes of versions) {
          const run = yield* claimed
          const workspace = yield* Effect.scoped(
            Effect.gen(function* () {
              const box = yield* provider.create({ id: run.run })
              const path = 'clip.bin'
              yield* box.writeFile(path, bytes)
              const digest = yield* localBlobs(root).put(
                id,
                box.readTaskFile(path, bytes.length),
              )
              yield* report(run, {
                state: 'succeeded',
                result: { ok: true, exit_code: 0 },
                files: [{ path, digest, size: bytes.length }],
              })
              return box.workspace
            }),
          )
          assert.isFalse(existsSync(workspace))
        }
        const port = yield* listenForApi(token, app, {
          blobs: localBlobs(root),
        })
        const events = (yield* readThread(app, id)).filter(
          (e) => e.type === 'artifact.added',
        )
        assert.lengthOf(events, 2)
        for (const [index, bytes] of versions.entries()) {
          const cursor = events[index]?.cursor
          assert.isDefined(cursor)
          const destination = join(dir.path, cursor)
          const { stdout } = yield* Effect.promise(() =>
            command(`http://127.0.0.1:${port}`, [
              'task',
              'download',
              id,
              '--cursor',
              cursor,
              '-o',
              destination,
              '--json',
            ]),
          )
          assert.deepInclude(JSON.parse(stdout), {
            cursor,
            size: bytes.length,
            verified: true,
          })
          assert.isTrue(
            bytes.equals(yield* Effect.promise(() => readFile(destination))),
          )
        }
      }),
    ),
  { tags: ['journey'] },
)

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
      signal:
        /* external deadline: abort a stalled upstream reply */ AbortSignal.timeout(
          15000,
        ),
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
        const initial = yield* queuedRun(id)
        const runnerApi = yield* inProcess
        const emptyClaim = yield* Deferred.make<void>()
        const { sessions, beats } = yield* runWithFakes(
          () => turns.shift() ?? [],
          {
            blobs,
            overrides: {
              claim: (input) =>
                Effect.tap(runnerApi.claim(input), (reply) =>
                  reply ? Effect.void : Deferred.succeed(emptyClaim, undefined),
                ),
            },
          },
        )
        const waiting = (
          checkpoint: 'question' | 'first review' | 'revised review',
          run: string,
        ) => {
          let observations = 0
          let state = 'unobserved'
          let stage = 'unobserved'
          return awaitTask(id, (task) => {
            observations++
            state = TaskState.literals.includes(task.state)
              ? task.state
              : 'unknown'
            stage =
              ['editing', 'draft', 'review', 'published'].find(
                (name) => name === task.stage,
              ) ?? (task.stage === null ? 'none' : 'unknown')
            const draft = task.runs[run]
            if (task.state !== 'waiting' || draft?.attempt !== 1) return false
            if (checkpoint === 'question')
              return (
                task.stage === 'draft' &&
                Object.values(task.questions).some(
                  (q) => q.run === run && q.state === 'open',
                )
              )
            return (
              draft.state === 'succeeded' &&
              task.stage === 'review' &&
              task.visits.review === (checkpoint === 'first review' ? 1 : 2)
            )
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                const clockMs = yield* Clock.currentTimeMillis
                const messages = sessions.reduce(
                  (n, s) => n + s.messages.length,
                  0,
                )
                const steering = beats.reduce(
                  (n, b) => n + b.steering.length,
                  0,
                )
                // Why stderr: the smoke reporters do not show the test logger.
                console.error(
                  `Waiting for ${checkpoint}: state=${state}, stage=${stage}, observations=${observations}, clockMs=${clockMs}, sessions=${sessions.length}, messages=${messages}, heartbeats=${beats.length}, steering=${steering}`,
                )
              }),
            ),
          )
        }
        yield* waiting('question', initial)
        const [question] = (yield* json('show', id)).questions
        assert.equal(question.text, 'Who should I greet?')
        assert.include(
          yield* run('task', 'answer', id, String(question.number), 'Alice'),
          'Answered',
        )
        yield* TestClock.adjust(defaults.runner.heartbeatMs)
        yield* waiting('first review', initial)
        assert.include(sessions[0]?.messages[1] ?? '', 'Alice')
        const inspect = ['approval', 'show', id, 'review']
        const first = yield* json(...inspect)
        assert.deepEqual(first.subject, { greeting: 'Hello!\n' })
        const [original] = (yield* json('show', id)).files
        // Why before rejection: the heartbeat also starts a claim. A late
        // empty reply can schedule its next tick after the revision's tick.
        yield* awaiting(
          'claim at the answer heartbeat',
          Deferred.await(emptyClaim),
        )
        const lost = yield* Effect.promise(() =>
          disconnect(url, id, 'reject', first.digest),
        )
        assert.include(lost.stderr, 'outcome_unknown')
        assert.equal(lost.stdout, '')
        const revised = yield* queuedRun(id)
        assert.notEqual(revised, initial)
        yield* TestClock.adjust(defaults.runner.claimMs)
        yield* waiting('revised review', revised)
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
  { tags: ['cli-journey'] },
)
