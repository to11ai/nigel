// Throwaway capacity experiment. The only database is a fresh disposable cluster.
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import {
  change,
  intend,
  reserve,
  schema,
  take,
  transaction,
} from './capacity.mjs'

const server = await startServer()
const pool = new pg.Pool({
  connectionString: server.address,
  max: 20,
  statement_timeout: 5000,
})
const many = (n, f) =>
  Promise.all(Array.from({ length: n }, (_, i) => f(i + 1)))
const scalar = async (sql, args) =>
  Object.values((await pool.query(sql, args)).rows[0])[0]

async function control() {
  await pool.query('create table naive(id int primary key)')
  // Force both transactions to see the last free place before either inserts.
  const clients = await many(2, () => pool.connect())
  try {
    await Promise.all(
      clients.map(async (c) => {
        await c.query('begin')
        assert.equal(
          (await c.query('select count(*)::int as used from naive')).rows[0]
            .used,
          0,
        )
      }),
    )
    await Promise.all(
      clients.map(async (c, i) => {
        await c.query('insert into naive values ($1)', [i])
        await c.query('commit')
      }),
    )
    return scalar('select count(*)::int from naive')
  } finally {
    for (const c of clients) c.release(true)
  }
}

const act = (id, action, charge) =>
  transaction(pool, (c) => change(c, id, action, charge))
const occupancy = (scope) =>
  scalar('select count(*)::int from held where scope=$1', [scope])
async function pressure(split) {
  await pool.query(
    `truncate job,reservation,quota; insert into quota select i::text,${split ? 1 : 10} from generate_series(1,10) i`,
  )
  await many(100, (i) => intend(pool, i, String(split ? Math.ceil(i / 10) : 1)))
  const times = []
  const start = performance.now()
  const admitted = (
    await many(100, async (i) => {
      return (await reserve(pool, i, false, times)) ? i : null
    })
  ).filter(Boolean)
  const elapsed = performance.now() - start
  times.sort((a, b) => a - b)
  assert.equal(admitted.length, 10)
  assert.equal(
    await scalar(
      'select max(n)::int from (select count(*) n from held group by scope) x',
    ),
    split ? 1 : 10,
  )
  const authorised = await many(100, (i) => act(i, 'authorise'))
  assert.equal(authorised.filter(Boolean).length, admitted.length)
  console.log(
    split ? '10 scopes' : '1 scope',
    admitted.length,
    'grants / 100; ms p50, p95, batch:',
    ...[times[49], times[94], elapsed].map((t) => t.toFixed(2)),
  )
  if (split) return
  await pool.query("update quota set places=3 where scope='1'")
  const next = authorised.indexOf(false) + 1
  assert.equal(await reserve(pool, next), false)
  await Promise.all(admitted.slice(0, 7).map((i) => act(i, 'settle')))
  assert.equal(await occupancy('1'), 3)
  assert.equal(await reserve(pool, next), false)
  await act(admitted[7], 'settle')
  assert.equal(await reserve(pool, next), true)
  assert.equal(await occupancy('1'), 3)
}

async function collision(id, first, second) {
  const a = await pool.connect(),
    b = await pool.connect()
  try {
    await a.query('begin')
    await b.query('begin')
    assert.equal(await change(a, id, first), true)
    const blocked = change(b, id, second)
    const end = performance.now() + 3000
    while (
      !(
        await a.query(
          'select pg_backend_pid() = any(pg_blocking_pids($1)) as waits',
          [b.processID],
        )
      ).rows[0].waits
    )
      assert.ok(performance.now() < end)
    await a.query('commit')
    const result = await blocked
    await b.query('commit')
    return result
  } finally {
    a.release(true)
    b.release(true)
  }
}

async function races() {
  await pool.query(
    `truncate job,reservation,quota; insert into quota values ('a',1),('b',1)`,
  )
  await many(6, (i) => intend(pool, i, i === 6 ? 'b' : 'a'))
  await intend(pool, 8, 'a')
  await reserve(pool, 8, true)
  // Resume the committed intent from the database with no in-memory owner.
  const orphan = await scalar(`select id from held where phase='requested'`)
  assert.equal(orphan, 8)
  assert.equal(
    (await many(2, () => act(orphan, 'authorise'))).filter(Boolean).length,
    1,
  )
  await act(orphan, 'settle')
  assert.equal(await occupancy('a'), 0)
  assert.ok(await reserve(pool, 1, true))
  assert.deepEqual(await many(2, () => reserve(pool, 1)), [true, true])
  assert.equal(await occupancy('a'), 1)
  assert.equal(await collision(1, 'cancel', 'authorise'), false)
  assert.ok(await reserve(pool, 2))
  assert.equal(await act(1, 'authorise'), false)
  assert.equal(await collision(2, 'authorise', 'cancel'), true)
  assert.equal(await reserve(pool, 3), false)
  await act(2, 'settle')
  await reserve(pool, 3)
  assert.ok(await transaction(pool, (c) => change(c, 3, 'authorise'), true))
  assert.deepEqual(await many(2, () => act(3, 'authorise')), [false, false])
  assert.equal(await reserve(pool, 4), false)
  assert.equal(await occupancy('a'), 1)
  console.log(
    'Two recovery workers, lost connections and both cancellation orders: no duplicate authorisation; uncertain job holds the only slot.',
  )
  await transaction(pool, async (c) => {
    await c.query(
      `select id from task where id=4 for update; select scope from quota where scope='a' for update`,
    )
    const start = performance.now()
    assert.ok(await act(5, 'cancel'))
    assert.ok(await reserve(pool, 6))
    assert.ok(await act(6, 'authorise'))
    assert.ok(await act(3, 'settle'))
    console.log(
      'Unrelated task, provider B and settlement completed with task 4 and quota A held:',
      (performance.now() - start).toFixed(2),
      'ms',
    )
  })
  await pool.query(
    `insert into request select 'a',i,i>5 from generate_series(1,25) i`,
  )
  const order = []
  for (let i = 0; i < 12; i++)
    order.push((await take(pool, 'a')).recovery ? 'R' : 'N')
  assert.equal(order.join(''), 'RRNRRNRRNRRN')
  console.log('Request schedule under backlog:', order.join(''))
}

async function local() {
  await pool.query(`update task set places=2,budget=10 where id=7`)
  assert.equal(await intend(pool, 70, 'a', 7, null), false)
  assert.equal(
    (await many(2, (i) => intend(pool, i + 70, 'a', 7, 6))).filter(Boolean)
      .length,
    1,
  )
  const first = await scalar('select id from job where owner=7')
  assert.ok(await intend(pool, 73, 'a', 7, 4))
  assert.equal(await intend(pool, 74, 'a', 7, 0), false)
  await reserve(pool, first)
  await pool.query('update task set allowed=false where id=7')
  assert.equal(await act(first, 'authorise'), false)
  await pool.query('update task set allowed=true where id=7')
  assert.ok(await act(first, 'authorise'))
  await act(first, 'settle')
  assert.equal(await intend(pool, 75, 'a', 7, 1), false)
  await pool.query("update job set charged=5 where owner=7 and phase='settled'")
  assert.ok(await intend(pool, 76, 'a', 7, 1))
  console.log(
    'Local cap, permission change, unknown bound and unsettled charges checked.',
  )
}

async function starvation(skipBusy) {
  const small = new pg.Pool({
    connectionString: server.address,
    max: 4,
    statement_timeout: 5000,
    application_name: 'contenders',
  })
  try {
    await pool.query(
      `truncate job,reservation,quota; insert into quota values ('a',1),('b',1)`,
    )
    await many(5, (i) => intend(pool, i, i === 5 ? 'b' : 'a'))
    const attempt = (i) => reserve(small, i, false, undefined, skipBusy)
    let busy, other
    await transaction(pool, async (c) => {
      await c.query(`select scope from quota where scope='a' for update`)
      busy = many(4, attempt)
      if (skipBusy) {
        assert.deepEqual(await busy, [null, null, null, null])
        assert.equal(await attempt(5), true)
        assert.equal(await occupancy('a'), 0)
      } else {
        const end = performance.now() + 3000
        while (
          (await scalar(
            `select count(*)::int from pg_stat_activity where application_name='contenders' and wait_event_type='Lock'`,
          )) !== 4
        )
          assert.ok(performance.now() < end)
        other = attempt(5)
        assert.equal(small.waitingCount, 1)
      }
    })
    if (skipBusy) {
      // Later sweep of durable intents. No spinning while the quota is busy.
      for (const { id } of (
        await pool.query(`select id from job where scope='a' order by id`)
      ).rows)
        await attempt(id)
    } else {
      assert.ok(await other)
      await busy
    }
    assert.equal(await occupancy('a'), 1)
    assert.equal(await occupancy('b'), 1)
    console.log(
      skipBusy
        ? 'Skipped A: B admitted before unlock; later sweep filled A once.'
        : 'Blocking control: B queued behind four clients waiting on A.',
    )
  } finally {
    await small.end()
  }
}

try {
  assert.equal(
    await control(),
    2,
    'unlocked control should oversubscribe one slot',
  )
  await pool.query(schema)
  await pool.query(
    'insert into task select i,10,100 from generate_series(1,100) i',
  )
  for (let i = 0; i < 3; i++) {
    await pressure(false)
    await pressure(true)
  }
  await races()
  await local()
  await starvation(false)
  await starvation(true)
} finally {
  await pool.end()
  await server.stop()
}
