import { text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { claimed, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

const token = 'local-control'
const server = Effect.gen(function* () {
  const clock = yield* TransactionClock
  const time = yield* Clock.Clock
  const port = yield* listenForApi(token, yield* Database, {
    writes: {
      user: alice,
      clock: {
        time: (tx) =>
          clock.time(tx).pipe(Effect.provideService(Clock.Clock, time)),
      },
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
  return port
})
it.effect(
  'sets the total above active usage and reports the committed budget',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const port = yield* server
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
        yield* api.raise(task, { durationMs: 1000 })
        yield* report(
          yield* claimed,
          { state: 'failed', reason: 'setup_failed' },
          1000,
        )
        yield* TestClock.adjust(1)
        const { failure } = yield* api.task(task)
        assert.isDefined(failure)
        yield* api.retry(task, { failure })
        const before = yield* api.task(task)
        assert.equal(before.reason, 'budget_time')
        const show = yield* run('show', task)
        assert.include(show.stdout.join('\n'), `1s used, 1s limit`)
        assert.include(
          show.stdout.join('\n'),
          `nigel task raise ${task} --duration <duration>`,
        )
        const refused = yield* run('raise', task, '--duration', '1s', '--json')
        assert.equal(refused.code, 1)
        assert.include(JSON.parse(refused.stdout.join('')).error, {
          code: 'invalid_input',
          field: 'duration_ms',
        })
        assert.deepEqual((yield* api.task(task)).head, before.head)
        const raised = yield* run(
          'raise',
          'issue-to-pr#1',
          '--duration',
          '1001ms',
          '--comment',
          `more ${token}`,
          '--json',
        )
        assert.equal(raised.code, 0, raised.stdout.join(''))
        const reply = JSON.parse(raised.stdout.join(''))
        assert.deepEqual(reply.budget, {
          oldMs: 1000,
          newMs: 1001,
          activeMs: 1000,
          remainingMs: 1,
        })
        assert.deepEqual(reply.masking, { replacements: 1 })
        assert.deepEqual(reply.head, (yield* api.task(task)).head)
        const text = yield* run('raise', task, '--duration', '2m')
        assert.equal(text.code, 0)
        assert.include(text.stdout.join('\n'), '1001ms → 2m 0s')
        assert.include(text.stdout.join('\n'), '1s used, 1m 59s remaining')
      }),
    ),
)

it.effect(
  'confirms one write before watching and never repeats a lost reply',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const port = yield* server
        yield* Effect.promise(async () => {
          for (const [mode, total, expected] of [
            ['end', '7h', '420m 0s'],
            ['broken', '8h', '480m 0s'],
            ['interrupt', '9h', '540m 0s'],
            ['connect', '10h', '600m 0s'],
            ['lost', '11h', '660m 0s'],
          ] as const) {
            const stop = new AbortController()
            const output: string[] = []
            const writes: string[] = []
            let atWatch: string | undefined
            await using proxy = await local(async (req, res) => {
              if (
                writes.length &&
                req.method === 'GET' &&
                atWatch === undefined
              ) {
                atWatch = output.join('\n')
                if (mode === 'connect') return res.destroy()
              }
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
              const write = req.method === 'POST'
              if (write) writes.push(req.url ?? '')
              const response = await fetch(
                `http://127.0.0.1:${port}${req.url}`,
                {
                  method: req.method,
                  headers: {
                    Authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                  },
                  body: write ? await text(req) : undefined,
                },
              )
              const body = await response.text()
              if (write && mode === 'lost') return res.destroy()
              res.writeHead(response.status, {
                'content-type': 'application/json',
              })
              res.end(body)
            })
            const result = await invoke(
              [
                'raise',
                'issue-to-pr#1',
                '--duration',
                total,
                mode === 'end' ? '--follow' : '-f',
              ],
              {
                env: { NIGEL_URL: proxy.url, NIGEL_TOKEN: token },
                signal: stop.signal,
                stdout: (line) => output.push(line),
              },
            )
            const diagnostic = result.stderr.join('\n')
            assert.deepEqual(writes, [`/tasks/${task}/raise`], diagnostic)
            if (mode === 'lost') {
              assert.equal(result.code, 1)
              assert.include(diagnostic, 'outcome_unknown')
              assert.include(diagnostic, `nigel task show ${task}`)
              assert.isUndefined(atWatch)
              assert.deepEqual(output, [])
            } else {
              assert.include(
                atWatch ?? '',
                `Raised active time limit for ${task}`,
              )
              assert.include(atWatch ?? '', expected)
              assert.equal(
                result.code,
                mode === 'end' ? 0 : mode === 'interrupt' ? 130 : 1,
              )
              if (mode === 'end') assert.equal(diagnostic, '')
              else {
                assert.include(
                  diagnostic,
                  mode === 'interrupt' ? 'Stopped watching' : 'Watch failed',
                )
                assert.include(
                  diagnostic,
                  `nigel task tail ${task} -f --after `,
                )
                assert.notMatch(
                  diagnostic,
                  /outcome_unknown|task raise|task show/,
                )
              }
            }
          }
        })
      }),
    ),
)

it('rejects invalid raises before any request and exposes the conflict in help', async () => {
  let requests = 0
  await using api = await local((_, res) => {
    requests++
    res.end()
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: token }
  for (const args of [
    [],
    ['--duration', '0s'],
    ['--duration', '2m', '-f'],
    ['--duration', '2m', '--follow'],
    ['--duration', '1s', '--duration', '2s'],
  ]) {
    const result = await invoke(['raise', 'api#42', '--json', ...args], { env })
    assert.equal(result.code, 2)
    assert.equal(JSON.parse(result.stdout.join('')).error.code, 'usage')
  }
  assert.equal(requests, 0)
  const help = await invoke(['raise', '--json', '--help'])
  assert.deepEqual(JSON.parse(help.stdout.join('')).incompatible, [
    ['--follow', '--json'],
  ])
})
