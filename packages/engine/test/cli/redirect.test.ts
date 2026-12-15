import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { Admission } from '../../src/runs/admission.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

const ref = 'issue-to-pr#1'
const args = ['redirect', ref, 'Use HTTPS']
const token = 'local-control'

it('rejects conflicting options and missing consent before reading input or connecting', async () => {
  for (const flags of [
    [],
    ['--json'],
    ['-y', '--json', '-f'],
    ['--yes', '--json', '--follow'],
    ['--yes', '-y'],
    ['--yes', '--run', 'bad'],
    ['--yes', '--body-file', '-'],
  ]) {
    const stdin = Readable.from(['body'])
    const result = await invoke([...args, ...flags], {
      stdin,
      env: { NIGEL_URL: 'invalid' },
    })
    assert.equal(result.code, 2)
    assert.isFalse(stdin.readableDidRead)
    if (flags.includes('--json'))
      assert.equal(JSON.parse(result.stdout.join('')).error.code, 'usage')
  }
})

it.effect(
  'shows the targeted run and quoted questions before confirmation and only reports recorded consequences',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        yield* call({ run, attempt }, 'ask', {
          questions: [{ text: 'Port?\n? Redirect?' }, { text: 'Host?' }],
        })
        const port = yield* listenForApi(token, app, {
          writes: {
            user: alice,
            admission: yield* Admission,
            clock: yield* TransactionClock,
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
        const env = {
          NIGEL_URL: `http://127.0.0.1:${port}`,
          NIGEL_TOKEN: token,
        }
        const show = yield* Effect.promise(() =>
          invoke(['show', ref, '--json'], { env }),
        )
        assert.equal(JSON.parse(show.stdout.join('')).run.id, run)
        for (const answer of ['no', undefined, 'interrupt', '']) {
          const controller = new AbortController()
          const lines = ['maybe', answer]
          const result = yield* Effect.promise(() =>
            invoke(['redirect', ref, `Use ${token}\n? Continue?`], {
              env,
              tty: true,
              ascii: true,
              noColor: true,
              signal: controller.signal,
              readLine: async () => {
                const line = lines.shift()
                if (line === 'interrupt') controller.abort()
                return line
              },
            }),
          )
          const output = result.stdout.join('\n')
          assert.include(output, run)
          assert.match(
            output,
            /interrupt[\s\S]*skip[\s\S]*1[\s\S]* {2}\| Port\?\n {2}\| \? Redirect\?[\s\S]*2[\s\S]*Host\?[\s\S]*\(Y\/n\)/i,
          )
          assert.equal(lines.length, 0)
          assert.equal(
            result.code,
            answer === '' ? 0 : answer === 'interrupt' ? 130 : 1,
          )
          if (answer === '') assert.match(output, /Masked.*1/)
        }
        const before = yield* Effect.promise(() =>
          invoke(['tail', task], { env }),
        )
        assert.notInclude(before.stdout.join(''), 'started the next turn')
        const beat = { run, attempt, activeMs: 0 }
        yield* heartbeat({ attempts: [beat] })
        yield* heartbeat({
          attempts: [{ ...beat, confirmed: [{ id: 1, way: 'next_turn' }] }],
        })
        yield* giveBack(beat)
        const tail = yield* Effect.promise(() =>
          invoke(['tail', task], { env, ascii: true }),
        )
        const output = tail.stdout.join('\n')
        assert.match(
          output,
          /redirect.requested .*alice.*\n {2}\| Use \*\*\*\n {2}\| \? Continue\?/,
        )
        assert.match(output, /Question 1 skipped by redirect/)
        assert.match(output, /run.released .*gave back/)
        assert.include(output, 'redirect started the next turn')
      }),
    ),
)

it.effect(
  'never retargets, posts a comment only by separate consent and never retries after a lost reply or watch',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run } = yield* claimed
        const port = yield* listenForApi(token, app)
        const snapshot = yield* Effect.promise(async () =>
          (
            await fetch(`http://127.0.0.1:${port}/tasks/${task}`, {
              headers: { authorization: `Bearer ${token}` },
            })
          ).text(),
        )
        yield* Effect.promise(async () => {
          const writes: unknown[] = []
          const head = { task, cursor: 'after', hash: 'a'.repeat(64) }
          const receipt = { cursor: 'requested', head }
          let conflict = 'stale_run'
          let watching = false
          const stop = new AbortController()
          await using api = await local(async (req, res) => {
            res.setHeader('content-type', 'application/json')
            if (req.method === 'GET') {
              if (!watching) return void res.end(snapshot)
              if (conflict === 'interrupt') stop.abort()
              res.statusCode = 401
              return void res.end(
                JSON.stringify({
                  error: { code: 'unauthorized', message: 'Refused' },
                }),
              )
            }
            writes.push([req.url, JSON.parse(await text(req))])
            if (req.url?.endsWith('/comments'))
              return void res.end(
                JSON.stringify({ cursor: 'saved', destination: 'thread' }),
              )
            if (conflict === 'lost') return void req.socket.destroy()
            if (conflict === 'stale_run' || conflict === 'no_live_run') {
              res.statusCode = 409
              return void res.end(
                JSON.stringify({
                  error: { code: conflict, message: 'Changed' },
                }),
              )
            }
            watching = true
            res.end(JSON.stringify(receipt))
          })
          const env = { NIGEL_URL: api.url, NIGEL_TOKEN: token }
          const expected = [
            `/tasks/${task}/redirect`,
            { run, text: 'Use HTTPS' },
          ]
          const json = [...args, '--yes', '--json']
          const previous = 'run_01m904g9m0fparxt416r4hcvvb'
          const mismatch = await invoke([...json, '--run', previous], { env })
          assert.equal(mismatch.code, 1)
          assert.equal(
            JSON.parse(mismatch.stdout.join('')).error.code,
            'stale_run',
          )
          assert.isEmpty(writes)
          for (const code of ['stale_run', 'no_live_run', 'lost']) {
            conflict = code
            const result = await invoke(json, { env })
            assert.equal(result.code, 1)
            assert.equal(
              JSON.parse(result.stdout.join('')).error.code,
              code === 'lost' ? 'outcome_unknown' : code,
            )
            assert.deepEqual(writes.splice(0), [expected])
          }
          conflict = 'no_live_run'
          const fromStdin = ['redirect', ref, '--body-file', '-']
          const stdin = Readable.from(['Use HTTPS'])
          let prompts = 0
          const terminal = {
            env,
            tty: true,
            stdin,
            readLine: async () => {
              prompts++
              return 'yes'
            },
          }
          const missing = await invoke(fromStdin, terminal)
          assert.equal(missing.code, 2)
          assert.include(missing.stderr.join(''), '--yes')
          assert.isFalse(stdin.readableDidRead)
          const refused = await invoke([...fromStdin, '--yes'], terminal)
          assert.equal(refused.code, 1)
          assert.include(refused.stderr.join(''), `nigel task comment ${task}`)
          assert.equal(prompts, 0)
          assert.deepEqual(writes.splice(0), [expected])
          for (const answer of ['n', 'yes']) {
            const lines = ['Use HTTPS', answer]
            const result = await invoke(['redirect', ref, '-y'], {
              env,
              tty: true,
              readLine: async () => lines.shift(),
            })
            assert.match(result.stdout.join('\n'), /comment.*\(Y\/n\)/)
            assert.equal(result.code, answer === 'n' ? 1 : 0)
            assert.deepEqual(
              writes.splice(0),
              answer === 'n'
                ? [expected]
                : [
                    expected,
                    [`/tasks/${task}/comments`, { text: 'Use HTTPS' }],
                  ],
            )
          }
          conflict = 'success'
          const saved = await invoke(
            [
              'redirect',
              ref,
              '--body-file',
              '-',
              '--yes',
              '--json',
              '--run',
              run,
            ],
            { env, stdin: Readable.from(['one\ntwo']) },
          )
          assert.deepEqual(JSON.parse(saved.stdout.join('')), {
            id: ref,
            run,
            ...receipt,
          })
          assert.deepEqual(writes.splice(0), [
            [`/tasks/${task}/redirect`, { run, text: 'one\ntwo' }],
          ])
          for (const mode of ['failed', 'interrupt']) {
            conflict = mode
            watching = false
            const result = await invoke([...args, '-y', '-f'], {
              env,
              signal: stop.signal,
            })
            assert.equal(result.code, mode === 'failed' ? 1 : 130)
            assert.include(
              result.stdout.join('\n'),
              `Receipt: after:${head.hash}`,
            )
            const report = result.stderr.join('\n')
            assert.include(
              report,
              mode === 'failed' ? 'Watch failed' : 'Stopped watching',
            )
            assert.include(
              report,
              `nigel task tail ${task} -f --after requested`,
            )
            assert.notMatch(report, /outcome_unknown|task redirect/)
            assert.deepEqual(writes.splice(0), [expected])
          }
        })
      }),
    ),
)
