import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { newTask, succeed } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

const gate = 'plan_approval'
const ref = 'issue-to-pr#1'
const waiting = Effect.gen(function* () {
  const { project } = yield* applyFiles(yield* fixtureFiles)
  const { id } = yield* createTask(newTask(project))
  yield* succeed(id, { plan: 'Go' })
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
  const env = { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token }
  return { id, api, env, digest: (yield* api.gate(id, gate)).digest }
})

it.effect(
  'returns the committed head for an explicit digest without prompting',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { api, id, env, digest } = yield* waiting
        const result = yield* Effect.promise(() =>
          invoke(
            [
              'approve',
              ref,
              gate,
              '--digest',
              digest,
              '--note',
              'Reviewed',
              '--json',
            ],
            { env },
          ),
        )
        assert.equal(result.code, 0, result.stdout.join())
        assert.deepEqual(
          JSON.parse(result.stdout.join()).head,
          (yield* api.task(id)).head,
        )
        assert.deepInclude(JSON.parse(result.stdout.join()), {
          gate,
          decision: 'approved',
          digest,
        })
        const answer = (yield* readThread(yield* Database, id)).find(
          (e) => e.type === 'gate.answered',
        )
        assert.deepInclude(answer?.payload, {
          board: 'cli',
          shown: 'none',
          note: 'Reviewed',
        })
      }),
    ),
)

it('requires a digest without a prompt and refuses shortcuts and conflicting modes before connecting', async () => {
  const tty = {
    tty: true,
    readLine: async () => assert.fail('unexpected prompt'),
  }
  for (const verb of ['approve', 'reject']) {
    const args = [verb, ref, gate]
    for (const io of [
      {},
      { tty: true },
      { ...tty, ci: true },
      { ...tty, tty: false },
    ])
      assert.equal((await invoke(args, io)).code, 2)
    for (const options of [
      ['--json'],
      ['--yes'],
      ['-y'],
      ['--digest', 'bad'],
      ['--note', ' '],
      ...['-f', '--follow'].map((f) => [
        f,
        '--json',
        '--digest',
        'a'.repeat(64),
      ]),
    ])
      assert.equal((await invoke([...args, ...options], tty)).code, 2)
    const help = await invoke([verb, '--help', '--json'])
    assert.deepInclude(JSON.parse(help.stdout.join()), {
      requiredWithoutPrompt: ['--digest'],
      incompatible: [['--follow', '--json']],
    })
  }
})

it.effect(
  'reviews before asking, stops on decline, EOF or interruption and saves an edited reason on Enter',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, env, digest, api } = yield* waiting
        const before = (yield* api.task(id)).head
        yield* Effect.promise(async () => {
          const io = { env, tty: true, noColor: true }
          const review = await invoke(['approval', 'show', ref, gate], io)
          for (const line of ['N', 'no', undefined, 'interrupt']) {
            const stop = new AbortController()
            const result = await invoke(['approve', ref, gate], {
              ...io,
              signal: stop.signal,
              readLine: async () => {
                if (line === 'interrupt') stop.abort()
                return line
              },
            })
            assert.equal(result.code, line === 'interrupt' ? 130 : 1)
            assert.deepEqual(result.stdout, [
              ...review.stdout,
              `? Approve ${gate} for ${ref}? (Y/n)`,
            ])
          }
          await using dir = await mkdtempDisposable(join(tmpdir(), 'reason-'))
          const editor = join(dir.path, 'editor')
          await writeFile(
            editor,
            `#!/bin/sh\nprintf 'Change\\nthis' > "$1"\n`,
            { mode: 0o700 },
          )
          const lines = ['/edit', 'maybe', ' ', '']
          const result = await invoke(['reject', ref, gate], {
            ...io,
            env: { ...env, EDITOR: editor },
            readLine: async () => lines.shift(),
          })
          assert.equal(result.code, 0, result.stderr.join())
          assert.equal(result.stdout[0], review.stdout[0])
          assert.include(result.stdout[0] ?? '', digest)
          assert.include(result.stdout[1] ?? '', '/edit')
          assert.deepEqual(
            result.stdout.slice(2, 5),
            Array(3).fill(`? Reject ${gate} for ${ref}? (Y/n)`),
          )
          const command = result.stdout.find((line) =>
            line.includes('nigel task verify'),
          )
          assert.isDefined(command)
          const verify = await invoke(command.trim().split(' ').slice(2), {
            env,
          })
          assert.equal(verify.code, 0, verify.stderr.join())
        })
        const answers = (yield* readThread(yield* Database, id)).filter(
          (e) => e.type === 'gate.answered',
        )
        assert.lengthOf(answers, 1)
        assert.equal(answers[0]?.prev_hash, before.hash)
        assert.deepInclude(answers[0]?.payload, {
          board: 'cli',
          shown: 'client',
          state: 'rejected',
          note: 'Change\nthis',
        })
      }),
    ),
)

it.effect(
  'never accepts an identical replacement or a subject removed after review',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { api, id, env, digest } = yield* waiting
        const change = Effect.gen(function* () {
          yield* api.decideGate(id, gate, { decision: 'rejected', digest })
          yield* succeed(id, { plan: 'Go' })
        })
        const run = Effect.runPromiseWith(
          yield* Effect.context<Effect.Services<typeof change>>(),
        )
        let prompts = 0
        const stale = yield* Effect.promise(() =>
          invoke(['approve', ref, gate], {
            env,
            tty: true,
            readLine: async () => {
              if (++prompts === 1) await run(change)
              return 'yes'
            },
          }),
        )
        assert.equal(stale.code, 1)
        assert.include(stale.stderr.join(), 'digest_mismatch')
        assert.include(
          stale.stderr.join(),
          `nigel task approval show ${id} ${gate}`,
        )
        assert.equal(prompts, 1)
        const next = yield* api.gate(id, gate)
        assert.deepEqual(next.subject, { plan: 'Go' })
        assert.notEqual(next.digest, digest)
        const source = yield* api.result(id, 'plan')
        yield* removePayload(id, source.cursor, 'Remove plan.', alice)
        const removed = yield* Effect.promise(() =>
          invoke(['reject', ref, gate, '--digest', next.digest, '--json'], {
            env,
          }),
        )
        assert.equal(removed.code, 1)
        assert.equal(
          JSON.parse(removed.stdout.join()).error.code,
          'subject_removed',
        )
        const events = yield* readThread(yield* Database, id)
        assert.lengthOf(
          events.filter((e) => e.type === 'gate.answered'),
          1,
        )
        // Further refusals by the same person at this opening only increment its count.
        assert.lengthOf(
          events.filter((e) => e.type === 'gate.refused'),
          1,
        )
      }),
    ),
)

for (const mode of ['lost', 'interrupt', 'broken', 'end'] as const) {
  it.effect(
    `sends one decision and distinguishes a lost reply from watching: ${mode}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { env, id, api } = yield* waiting
          const stop = new AbortController()
          const output: string[] = []
          const writes: string[] = []
          let atWatch: string | undefined
          const verb = mode === 'interrupt' ? 'reject' : 'approve'
          const result = yield* Effect.promise(async () => {
            await using proxy = await local(async (req, res) => {
              const write = req.method === 'POST'
              if (writes.length && !write) atWatch ??= output.join('\n')
              if (req.url?.includes('/stream')) {
                if (mode === 'interrupt') return stop.abort()
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.end(
                  mode === 'broken'
                    ? 'id: bad\ndata: {}\n\n'
                    : 'event: end\ndata: {}\n\n',
                )
                return
              }
              if (write) writes.push(req.url ?? '')
              const reply = await fetch(`${env.NIGEL_URL}${req.url}`, {
                method: req.method,
                headers: {
                  Authorization: `Bearer ${env.NIGEL_TOKEN}`,
                  'content-type': 'application/json',
                },
                body: write ? await text(req) : undefined,
              })
              const body = await reply.text()
              if (write && mode === 'lost') return res.destroy()
              res.writeHead(reply.status, {
                'content-type': 'application/json',
              })
              res.end(body)
            })
            const lines = ['y']
            return await invoke(
              [
                verb,
                ref,
                gate,
                '--note',
                'Ready',
                mode === 'end' ? '--follow' : '-f',
              ],
              {
                env: { ...env, NIGEL_URL: proxy.url },
                signal: stop.signal,
                tty: true,
                noColor: true,
                readLine: async () => lines.shift(),
                stdout: (line) => output.push(line),
              },
            )
          })
          const diagnostic = result.stderr.join('\n')
          assert.deepEqual(
            writes,
            [`/tasks/${id}/gates/${gate}/decision`],
            diagnostic,
          )
          const { head, gates } = yield* api.task(id)
          assert.isEmpty(gates)
          assert.equal(
            result.code,
            mode === 'end' ? 0 : mode === 'interrupt' ? 130 : 1,
            diagnostic,
          )
          if (mode === 'lost') {
            assert.include(diagnostic, 'outcome_unknown')
            assert.isUndefined(atWatch)
            assert.notInclude(output.join(''), 'task verify')
            return
          }
          assert.include(
            atWatch ?? '',
            `${verb === 'reject' ? 'Rejected' : 'Approved'} ${gate}`,
          )
          assert.include(
            atWatch ?? '',
            `nigel task verify ${id} --head ${head.cursor}:${head.hash}`,
          )
          if (mode === 'end') assert.equal(diagnostic, '')
          else {
            assert.include(
              diagnostic,
              mode === 'interrupt' ? 'Stopped watching' : 'Watch failed',
            )
            assert.include(diagnostic, `nigel task tail ${id} -f --after `)
            assert.notMatch(
              diagnostic,
              /outcome_unknown|task (approve|reject|show)/,
            )
          }
        }),
      ),
  )
}
