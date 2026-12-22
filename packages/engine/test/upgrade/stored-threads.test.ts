import { readFileSync } from 'node:fs'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from '@effect/vitest'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { Effect, Schema } from 'effect'
import { runCli } from '../../src/cli/run.ts'
import { freePort } from '../../src/local/postgres.ts'
import { Event } from '../../src/store/event.ts'
import { readable } from '../../src/store/readers.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { unreadableTasks } from '../../src/store/unreadable-tasks.ts'
import { acceptanceSecrets } from '../helpers/acceptance.ts'
import { byHand, driftOfTask } from '../helpers/fold.ts'
import {
  loadLocalThread,
  loadThread,
  storedThreads,
} from '../helpers/stored.ts'

const threads = await storedThreads()
function named(name: string) {
  const thread = threads.find((t) => t.release === '0.1' && t.name === name)
  assert.isDefined(thread)
  return thread
}

it('keeps the revised plan awaiting approval and the verified merge', () => {
  assert.deepStrictEqual(
    threads.filter((t) => t.release === '0.1').map((t) => t.name),
    ['issue-to-merged', 'waits-for-approval'],
  )
  const waiting = named('waits-for-approval')
  const finished = named('issue-to-merged')
  const rows = (thread: typeof waiting, name: string) =>
    thread.tables.find((t) => t.name === name)?.rows
  expect(rows(waiting, 'tasks')).toMatchObject([
    {
      state: 'waiting',
      stage: 'plan_approval',
      visits: { plan: 2, plan_review: 2 },
    },
  ])
  expect(rows(waiting, 'gates')).toMatchObject([
    { gate: 'plan_approval', state: 'open' },
  ])
  expect(rows(finished, 'tasks')).toMatchObject([
    {
      state: 'finished',
      rounds: { build: 2 },
      results: {
        verify_merge: { verified: true, repository: 'acme/api' },
        outcome: { verdict: 'met' },
      },
    },
  ])
  expect(rows(finished, 'gates')?.filter((g) => g.state === 'open')).toEqual([])
})

const ajv = new Ajv2020()
for (const { type, v } of readable()) {
  const key = `${type}.v${v}`
  const path = new URL(`../../schemas/events/${key}.json`, import.meta.url)
  ajv.addSchema(JSON.parse(readFileSync(path, 'utf8')), key)
}

for (const thread of threads) {
  const name = `${thread.release}/${thread.name}`
  it(`${name} has no secret value or real repository`, () => {
    const text = JSON.stringify(thread)
    for (const [, value] of acceptanceSecrets)
      assert.isFalse(text.includes(value))
    assert.notMatch(text, /ghp_|\bsk-/)
    assert.isFalse(text.includes('to11ai/nigel'))
  })
  it.effect(
    `${name} verifies both chains, every payload and the stored state`,
    () =>
      Effect.gen(function* () {
        const { app, tasks } = yield* loadThread(thread)
        assert.isNotEmpty(tasks)
        assert.deepStrictEqual(yield* unreadableTasks(app), [])
        for (const task of tasks) {
          assert.deepStrictEqual(yield* driftOfTask(app, task), [])
          const events: Event[] = []
          while (true) {
            const page = yield* readThread(app, task, {
              after: events.at(-1)?.cursor,
            })
            if (!page.length) break
            events.push(...page)
          }
          assert.deepStrictEqual(yield* verifyThread(app, task), {
            fits: true,
            events: events.length,
          })
          assert.deepStrictEqual(
            new Set(events.map((e) => e.class)),
            new Set(['process', 'stream']),
          )
          for (const event of events) {
            assert.isTrue(Schema.is(Event)(event))
            assert.isDefined(event.salt)
            assert.equal(event.hash_v, 1)
            const key = `${event.type}.v${event.v}`
            assert.isTrue(
              ajv.validate(key, event.payload),
              `${key}: ${ajv.errorsText()}`,
            )
          }
        }
      }),
  )
}

const forCorruption = Effect.fnUntraced(function* (why: string) {
  const {
    app,
    owner,
    tasks: [task],
  } = yield* loadThread(named('issue-to-merged'))
  assert.isDefined(task)
  yield* byHand(owner, task, why)
  return { app, owner, task }
})

it.effect('a changed task disagrees with the fold', () =>
  Effect.gen(function* () {
    const { app, owner, task } = yield* forCorruption(
      'deliberately changed task state',
    )
    yield* owner.query(`update tasks set state = 'open' where id = $1`, [task])
    assert.deepStrictEqual(yield* driftOfTask(app, task), [
      'state: the row holds "open", the fold gives "finished"',
    ])
  }),
)

it.effect('a changed payload breaks its hash', () =>
  Effect.gen(function* () {
    const { app, owner, task } = yield* forCorruption(
      'deliberately changed payload',
    )
    yield* owner.query(
      `update events set payload = '{}' where type = 'task.created' and task = $1`,
      [task],
    )
    assert.deepInclude(yield* verifyThread(app, task), {
      fits: false,
      type: 'task.created',
      field: 'payload_hash',
    })
  }),
)

for (const [name, open] of [
  ['waits-for-approval', true],
  ['issue-to-merged', false],
] as const) {
  it(`nigel up ${open ? 'names the unreadable open task' : 'ignores the unreadable ended task'}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'upgrade-'))
    const faults = await loadLocalThread(
      dir.path,
      named(name),
      (owner, app, [task]) =>
        Effect.gen(function* () {
          assert.isDefined(task)
          const changed = yield* owner.query(
            `update events set v = 2 where type = 'task.created' and task = $1 returning task`,
            [task],
          )
          assert.deepStrictEqual(changed, [{ task }])
          const expected = open
            ? [{ task, reason: 'event' as const, type: 'task.created', v: 2 }]
            : []
          assert.deepStrictEqual(yield* unreadableTasks(app), expected)
          return expected
        }),
    )
    const stop = new AbortController()
    const out: string[] = []
    const code = await runCli(
      [
        'up',
        '--data',
        dir.path,
        '--port',
        String(await freePort()),
        '--trusted-local',
        '--json',
      ],
      {
        env: {},
        stdout: (line) => {
          out.push(line)
          stop.abort()
        },
        stderr: assert.fail,
        signal: stop.signal,
      },
    )
    assert.equal(code, open ? 1 : 0)
    expect(JSON.parse(out.join(''))).toMatchObject(
      open
        ? {
            error: {
              code: 'startup_failed',
              message: `Unreadable tasks: ${JSON.stringify(faults)}`,
            },
          }
        : { status: 'ready' },
    )
  }, 20000)
}
