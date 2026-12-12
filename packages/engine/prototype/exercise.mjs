// Disposable experiment. Force both orders against a private Postgres instance.
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { compile, content, play, software } from './lab.mjs'
import { replay, step } from './model.mjs'

const transfer = ['submit', 'receipt', 'transfer']
const finish = [...transfer, 'finish']
for (const [from, to] of [
  ['before: pass', 'before: start'],
  ['result.build', 'result.missing'],
  ['agent: developer', 'when: false\n            agent: developer'],
  ['task.results.implement.build', 'task.results.merge.build'],
  ['contract: ci_build', 'contract: video_render'],
  ['type: string', 'type: array'],
  ['requirements.tests.passed', 'requirements.foo.passed'],
]) {
  assert.throws(() => compile(software.yaml.replace(from, to)), undefined, from)
}
for (const p of [content, software]) {
  const base = play(p, transfer)
  for (const value of [{}, { [p.field]: ['op-1'] }, { [p.field]: 'foreign' }])
    assert.equal(step(p, base, value).state, base)
  for (const actions of [
    ['submit', 'finish'],
    ['submit', 'receipt', 'finish'],
    ['strict', 'receipt', 'transfer', 'finish'],
    [...transfer, 'child', 'finish'],
  ])
    assert.equal(play(p, actions).results, 0)
  assert.equal(
    play(p, ['strict', 'receipt', 'transfer', 'passed', 'finish']).results,
    1,
  )
  const success = play(p, [...finish, 'passed', 'next', 'dispatch', 'dispatch'])
  assert.deepEqual(
    [
      success.entries,
      success.runs,
      success.results,
      success.submissions,
      success.dispatches,
    ],
    [3, 3, 1, 1, 1],
  )
  assert.deepEqual(
    replay(p, JSON.parse(JSON.stringify(success.history))),
    success,
  )
  assert.equal(
    play(p, [...finish, 'passed', 'next', 'change', 'dispatch']).dispatches,
    0,
  )
  assert.equal(play(p, ['move']).entries, 1)
}
const waiting = play(content, [...finish, 'next'])
assert.deepEqual(
  [waiting.entries, waiting.runs, waiting.phase],
  [3, 2, 'waiting'],
)
assert.equal(
  play(content, [...finish, 'next', 'passed', 'expire', 'dispatch']).dispatches,
  0,
)
assert.equal(play(content, [...finish, 'negative', 'move']).stage, 'metadata')
assert.equal(play(software, [...finish, 'change', 'passed']).phase, 'decision')
assert.equal(play(software, [...finish, 'outage']).round, 1)
const negative = [...finish, 'negative']
const redo = play(software, [...negative, ...transfer, { build: 'op-1' }])
assert.deepEqual([redo.results, redo.round], [1, 2])
assert.equal(
  play(software, [...negative, ...negative, ...negative]).phase,
  'decision',
)
console.log(
  'Both factories: invalid bindings, handoff, verdicts, moves, dispatch and replay checked.',
)

const server = await startServer()
const [a, b] = [1, 2].map(
  () => new pg.Client({ connectionString: server.address }),
)
async function read(client) {
  const { rows } = await client.query(
    'select fact from facts order by position',
  )
  return replay(
    content,
    rows.map((r) => r.fact),
  )
}
async function act(client, action) {
  await client.query('begin')
  await client.query('select id from task for update')
  const before = await read(client)
  const { state } = step(content, before, action)
  for (const [i, event] of state.history.entries())
    if (i >= before.history.length)
      await client.query('insert into facts values ($1,$2)', [i, event])
  return state
}
try {
  await a.connect()
  await b.connect()
  await a.query(
    'create table task(id int primary key); insert into task values(1); create table facts(position int primary key, fact jsonb)',
  )
  for (const [first, second, commit, expected] of [
    ['child', 'finish', 'commit', [true, 0]],
    ['finish', 'child', 'commit', [false, 1]],
    ['transfer', 'finish', 'rollback', [false, 0]],
    ['transfer', 'finish', 'commit', [false, 1]],
    ['finish', 'transfer', 'commit', [false, 0]],
  ]) {
    await a.query('truncate facts')
    for (const action of [first, second].includes('transfer')
      ? transfer.slice(0, 2)
      : transfer) {
      await act(a, action)
      await a.query('commit')
    }
    await act(a, first)
    const concurrent = act(b, second)
    const until = Date.now() + 5000
    while (
      !(
        await a.query(
          'select pg_backend_pid() = any(pg_blocking_pids($1)) as blocked',
          [b.processID],
        )
      ).rows[0].blocked
    )
      assert.ok(Date.now() < until, 'second client did not block')
    await a.query(commit)
    await concurrent
    await b.query('commit')
    const recovered = await read(a)
    assert.deepEqual([recovered.child, recovered.results], expected)
    console.log(
      first,
      commit,
      'then',
      second,
      ': other write',
      recovered.child,
      'accepted results',
      recovered.results,
    )
  }
} finally {
  await Promise.allSettled([a.end(), b.end()])
  await server.stop()
}
