// Throwaway A6–A7. Disposable PostgreSQL, two factories and one provider.
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { change, intend, schema, transaction } from './capacity.mjs'

const server = await startServer()
const connect = () =>
  new pg.Pool({
    connectionString: server.address,
    max: 8,
    statement_timeout: 5000,
  })
let pool = connect()
async function restart() {
  await pool.end()
  pool = connect()
}
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i)
const request = (id, owner = id) => intend(pool, id, 'account', owner, 40)
const act = (id, a) => transaction(pool, (c) => change(c, id, a))
// A receipt answers a lost reply even when the request has since left the
// queue. Only an accepted, still wanted job can consume a waiting place.
const extension = `
alter table job add column ended boolean default false, add column manual boolean default false,
  add column next_poll int default 0;
create table receipt(id int primary key,result text not null);
create view waiting as select j.id from job j join receipt using(id)
  where result='accepted' and phase='requested' and not exists(select from reservation r where r.id=j.id);
create view running as select j.id from job j join held using(id) where not j.ended;
create view due as
  select id,'observe' as kind,next_poll as tick from job where phase='authorised' and not ended
  union all select id,'bill',0 from job where phase='authorised' and charged is null and not manual;`

async function decide(id) {
  return transaction(pool, async (c) => {
    if (!(await c.query('select * from quota for update skip locked')).rowCount)
      return null
    const prior = await c.query('select result from receipt where id=$1', [id])
    if (prior.rowCount) return prior.rows[0].result
    const {
      rows: [{ result }],
    } = await c.query(
      `insert into receipt select id,case
      when phase='withdrawn' then 'withdrawn'
      when (select count(*) from waiting)>=4 then 'full' else 'accepted' end
      from job where id=$1 returning result`,
      [id],
    )
    return result
  })
}

async function grant(id) {
  return transaction(pool, async (c) => {
    if (!(await c.query('select * from quota for update skip locked')).rowCount)
      return false
    return (
      (
        await c.query(
          `insert into reservation select id from waiting where id=$1
      and (select count(*) from held)<8
      and (select count(*) from running)<(select places from quota)`,
          [id],
        )
      ).rowCount === 1
    )
  })
}

async function evidence(id, kind) {
  return transaction(pool, async (c) => {
    await c.query(
      'select id from task where id=(select owner from job where id=$1) for update',
      [id],
    )
    if (kind === 'end')
      await c.query(
        `update job set ended=true,phase=case when charged is not null then 'settled' else phase end
      where id=$1 and phase='authorised' and not ended`,
        [id],
      )
    else
      await c.query(
        `update job set charged=28,phase=case when ended then 'settled' else phase end
      where id=$1 and phase='authorised' and charged is null`,
        [id],
      )
  })
}

async function count(table) {
  return (await pool.query(`select count(*)::int n from ${table}`)).rows[0].n
}
async function reset() {
  await pool.query(`truncate job,reservation,task,quota,receipt;
    insert into quota values('account',8);
    insert into task(id,places,budget) select i,1,40 from generate_series(1,100) i`)
}

async function saturation() {
  await reset()
  for (const id of range(8)) {
    assert.ok(await request(id))
    assert.equal(await decide(id), 'accepted')
    assert.ok(await grant(id))
    assert.ok(await act(id, 'authorise'))
  }
  for (const id of range(5, 9)) {
    await request(id)
    assert.equal(await decide(id), id === 13 ? 'full' : 'accepted')
  }
  assert.equal(await count('waiting'), 4)
  assert.equal(await count('due'), 16)
  await act(1, 'cancel')
  await restart()
  const obligations = (
    await pool.query('select id,kind from due order by id,kind')
  ).rows
  assert.deepEqual(
    obligations,
    range(8).flatMap((id) => [
      { id, kind: 'bill' },
      { id, kind: 'observe' },
    ]),
  )
  for (let tick = 1; tick <= 100; tick++)
    await pool.query('update job set next_poll=$1 where id=2', [tick])
  assert.equal(await count('due'), 16)
  assert.equal(await count('due where tick=100'), 1)
  await Promise.all(range(8).map((id) => evidence(id, 'end')))
  await pool.query('update job set manual=true where id=1')
  await restart()
  assert.equal(await count('running'), 0)
  assert.equal(await count('held'), 8)
  assert.equal(await count('due'), 7)
  assert.equal(await grant(9), false)
  await Promise.all([evidence(2, 'bill'), evidence(2, 'bill')])
  assert.equal(await count('held'), 7)
  assert.equal(await grant(9), true)
  assert.equal(await grant(10), false)
  await evidence(1, 'bill')
  assert.equal(await grant(10), true)
  assert.equal(await count('held'), 8)
  assert.equal(await count('due'), 6)
  assert.ok(await act(9, 'authorise'))
  await evidence(9, 'bill')
  assert.equal(await count('running'), 2)
  assert.equal(await count('held'), 8)
  assert.equal(await count('due where id=9'), 1)
  await restart()
  await evidence(9, 'end')
  assert.equal(await count('held'), 7)
  console.log(
    'A6 full backlog 4, duties after reconnect 16; 100 polls coalesced; ended 8, active 0, exposure 8; automatic bills 7; duplicate + late settlements freed exactly 2',
  )
}

async function overload() {
  await reset()
  const ids = range(100)
  await Promise.all(ids.map((id) => request(id)))
  assert.equal(await count('job'), 100)
  assert.equal(
    (await Promise.all(ids.map((id) => request(id + 100, id)))).filter(Boolean)
      .length,
    0,
  )
  // Each pair competes from a different factory. Retry only missed locks in
  // bounded waves, simulating the next wake rather than a blocking lock.
  let pending = range(50).flatMap((i) => [i, i + 50])
  for (let wave = 0; pending.length && wave < 100; wave++) {
    const answers = await Promise.all(pending.map((id) => decide(id)))
    pending = pending.filter((_, i) => answers[i] === null)
  }
  assert.equal(pending.length, 0)
  await restart()
  const decisions = (await pool.query('select * from receipt order by id')).rows
  const winners = decisions.filter((r) => r.result === 'accepted')
  assert.equal(winners.length, 4)
  assert.equal(decisions.length, 100)
  assert.equal(await count('waiting'), 4)
  for (const r of decisions) {
    assert.equal(await decide(r.id), r.result)
    if (r.result === 'full') assert.ok(await act(r.id, 'cancel'))
  }
  assert.equal(await count("job where phase='requested'"), 4)
  for (const { id } of winners) await act(id, 'cancel')
  assert.equal(await count('waiting'), 0)
  for (const r of decisions) {
    assert.equal(await decide(r.id), r.result)
    assert.equal(await grant(r.id), false)
  }
  console.log(
    'A7 100 local intents, 100 extra blocked locally, 4 accepted, 96 refused; lost replies stable after capacity returned',
  )
  await reset()
  for (const id of [1, 2, 3, 4, 51, 52]) await request(id)
  await transaction(pool, async (c) => {
    await c.query('select * from quota for update')
    assert.equal(await decide(1), null)
    assert.ok(await act(52, 'cancel'))
  })
  assert.equal(await decide(52), 'withdrawn')
  // Drop a connection with the provisional decision still uncommitted.
  const lost = await pool.connect()
  await lost.query(
    `begin;select * from quota for update;insert into receipt values(1,'full')`,
  )
  lost.release(true)
  await restart()
  const replies = await Promise.all(range(12).map(() => decide(1)))
  assert.ok(replies.includes('accepted'))
  assert.ok(replies.every((r) => r === null || r === 'accepted'))
  assert.equal(await count('waiting'), 1)
  for (const id of range(3, 2)) assert.equal(await decide(id), 'accepted')
  assert.equal(await decide(51), 'full')
  await request(53)
  assert.equal(await decide(53), 'full')
  assert.ok(await grant(1))
  await act(1, 'cancel')
  assert.equal(await act(1, 'authorise'), false)
  assert.ok(await grant(2))
  const sends = await Promise.all(range(12).map(() => act(2, 'authorise')))
  assert.equal(sends.filter(Boolean).length, 1)
  await act(2, 'cancel')
  assert.equal(await count('held'), 1)
  assert.equal(await decide(51), 'full')
  // Without a durable refusal, retrying the same unanswered attempt silently
  // turns a rejection into acceptance. Discard only the control receipt.
  assert.equal(await count('waiting'), 2)
  await pool.query('delete from receipt where id=53')
  assert.equal(await decide(53), 'accepted')
  console.log(
    'A7 after capacity returns: retained refusal stays full, discarded refusal becomes accepted',
  )
  assert.equal(await count("job where id=51 and phase='requested'"), 1)
  await act(51, 'cancel')
  assert.ok(await request(151, 51))
  assert.equal(await decide(151), 'accepted')
  assert.equal(await decide(51), 'full')
  console.log(
    'A7 first factory filled 4/4; second refused. Contention spent no slot; cancellation fenced dispatch; 12 workers, 1 authorisation',
  )
}

try {
  await pool.query(schema + extension)
  await saturation()
  await overload()
} finally {
  await pool.end()
  await server.stop()
}
