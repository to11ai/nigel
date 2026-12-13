// Throwaway experiment. Amounts are thousandths of one currency. Time is controlled.
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { transaction } from './capacity.mjs'

const server = await startServer()
const pool = new pg.Pool({
  connectionString: server.address,
  max: 12,
  statement_timeout: 5000,
})
const one = async (c, sql, args = []) => (await c.query(sql, args)).rows[0]
const act = (id, action, value) =>
  transaction(pool, (c) => decide(c, id, action, value))
const state = () =>
  one(
    pool,
    `select used,blocked,(select count(*)::int from held) slots from task`,
  )
const reset = async (budget = 40000, places = 1) => {
  await pool.query(
    'truncate task,offer,decision,stopped; update clock set tick=0',
  )
  await pool.query('insert into task values(1,$1,0,false)', [budget])
  await pool.query('update quota set places=$1', [places])
}

async function races() {
  for (const [winner, loser] of [
    ['expire', 'send'],
    ['send', 'expire'],
    ['cancel', 'send'],
    ['send', 'cancel'],
    ['send', 'send'],
  ]) {
    await reset()
    assert.ok(await offer(1, 1, 39000, 1000))
    if (winner === 'expire') await pool.query('update clock set tick=10')
    let other
    await transaction(
      pool,
      async (c) => {
        assert.ok(await decide(c, 1, winner))
        if (loser === 'expire') await pool.query('update clock set tick=10')
        other = act(1, loser)
        assert.equal(await offer(2, 2, 1), false)
      },
      true,
    )
    assert.equal(await other, loser === 'cancel')
    const sent = winner === 'send'
    assert.deepEqual(await state(), {
      used: sent ? 40000 : 0,
      slots: sent ? 1 : 0,
      blocked: false,
    })
    if (!sent) {
      assert.equal(await offer(2, 1, 3000), winner === 'expire')
      assert.equal(await act(1, 'send'), false)
    }
    console.log(winner, 'before', loser, await state())
  }
  await reset()
  await offer(1, 1, 1)
  await assert.rejects(
    transaction(pool, async (c) => {
      assert.ok(await decide(c, 1, 'send'))
      throw Error('abort')
    }),
    /abort/,
  )
  await pool.query('update clock set tick=10')
  assert.equal(await act(1, 'send'), false)
  assert.equal(await offer(2, 2, 1), false)
  assert.ok(await act(1, 'expire'))
  assert.equal(await act(1, 'expire'), false)
  assert.ok(await offer(2, 1, 1))
  assert.ok(await act(2, 'send'))
  assert.equal(await act(1, 'send'), false)
  await reset()
  await offer(1, 1, 100)
  await pool.query('update clock set tick=10')
  await act(1, 'expire')
  assert.ok(await offer(2, 1, 100))
  // Cancellation names the intention, even if the caller saw the previous grant.
  assert.ok(await act(1, 'cancel'))
  assert.equal(await act(2, 'send'), false)
  assert.equal(await offer(3, 1, 100), false)
  assert.equal((await state()).slots, 0)
}

async function money() {
  await reset(100000, 100)
  const ids = Array.from({ length: 100 }, (_, i) => i + 1)
  const first = await Promise.all(ids.map((i) => offer(i, i, 3000)))
  // Revisit every skipped quota once in queue order before racing the task budget.
  for (const id of ids) {
    if (!first[id - 1]) assert.ok(await offer(id, id, 3000))
  }
  assert.equal((await state()).slots, 100)
  const accepted = await Promise.all(ids.map((i) => act(i, 'send')))
  assert.equal(accepted.filter(Boolean).length, 33)
  assert.deepEqual(await state(), { used: 99000, slots: 33, blocked: false })
  const rebuilt = await one(
    pool,
    `select sum(coalesce(bill,maximum))::int as used from offer join decision using(id) where outcome='send'`,
  )
  assert.equal(rebuilt.used, (await state()).used)
  console.log('100 x $3 against $100', await state())
  await reset(40000, 2)
  await offer(1, 1, 39000, 1000)
  assert.ok(await transaction(pool, (c) => decide(c, 1, 'send'), true))
  await act(1, 'cancel')
  await offer(2, 2, 1)
  assert.equal(await act(2, 'send'), false)
  assert.equal(await act(1, 'recover', 1001), false)
  assert.ok(await act(1, 'recover', 1000))
  assert.equal(await act(1, 'recover', 1000), false)
  await act(1, 'end')
  await act(1, 'partial', 15000)
  assert.deepEqual(await state(), { used: 40000, slots: 0, blocked: false })
  const bills = await Promise.all([
    act(1, 'bill', 28000),
    act(1, 'bill', 28000),
  ])
  assert.equal(bills.filter(Boolean).length, 1)
  assert.equal(await act(1, 'partial', 15000), false)
  assert.equal((await state()).used, 28000)
  await offer(3, 3, 12001)
  assert.equal(await act(3, 'send'), false)
  await offer(4, 4, 12000)
  assert.ok(await act(4, 'send'))
  console.log(
    'late inclusive bill $28, admitted exactly $12 more',
    await state(),
  )
  await reset(100000, 2)
  await offer(1, 1, 40000)
  await act(1, 'send')
  await act(1, 'bill', 45000)
  await offer(2, 2, 1)
  assert.equal(await act(2, 'send'), false)
  assert.deepEqual(await state(), { used: 45000, slots: 1, blocked: true })
  console.log('broken bound', await state())
}

async function install() {
  await pool.query(`create table clock(tick int); insert into clock values(0);
 create table quota(places int); insert into quota values(1);
 create table task(id int primary key, budget int, used int, blocked boolean);
 create table stopped(job int primary key);
 create table offer(id int primary key, job int, deadline int, maximum int, recovery int);
 create table decision(id int primary key references offer, outcome text,
 ended boolean default false, observed int, bill int, recovery_used int);
 create view held as select o.id from offer o left join decision d using(id)
 where (d.id is null and not exists(select from stopped where job=o.job)) or (outcome='send' and not ended);`)
}

// No decision yet means occupied. Only an expired or refused grant can be replaced.
async function offer(id, job, price, recovery = 0) {
  return transaction(pool, async (c) => {
    const q = await one(c, 'select places from quota for update skip locked')
    if (!q) return false
    return (
      (
        await c.query(
          `insert into offer select $1,$2,tick+10,$3,$4 from clock
    where (select count(*) from held)<$5 and not exists(select from stopped where job=$2) and not exists(
      select from offer left join decision using(id) where job=$2 and
      (outcome is null or outcome not in ('expire','refuse')))
    on conflict do nothing`,
          [id, job, price + recovery, recovery, q.places],
        )
      ).rowCount === 1
    )
  })
}

async function decide(c, id, action, value) {
  const task = await one(c, 'select * from task for update')
  const g = await one(
    c,
    'select * from offer left join decision using(id) cross join clock where id=$1',
    [id],
  )
  if (!g) return false
  if (action === 'cancel')
    return (
      (
        await c.query('insert into stopped values($1) on conflict do nothing', [
          g.job,
        ])
      ).rowCount === 1
    )
  if (!g.outcome) {
    if (!['send', 'expire'].includes(action)) return false
    if (await one(c, 'select job from stopped where job=$1', [g.job]))
      return false
    const expired = g.tick >= g.deadline
    if ((action === 'expire') !== expired) return false
    if (action === 'send') {
      if (task.blocked || task.used + g.maximum > task.budget) action = 'refuse'
      else await c.query('update task set used=used+$1', [g.maximum])
    }
    await c.query('insert into decision(id,outcome) values($1,$2)', [
      id,
      action,
    ])
    return action !== 'refuse'
  }
  if (g.outcome !== 'send') return false
  if (action === 'end' && !g.ended)
    await c.query('update decision set ended=true where id=$1', [id])
  else if (g.bill !== null) return false
  else if (
    action === 'recover' &&
    !task.blocked &&
    !g.ended &&
    g.recovery_used === null &&
    value <= g.recovery
  )
    await c.query('update decision set recovery_used=$2 where id=$1', [
      id,
      value,
    ])
  else if (action === 'partial')
    await c.query('update decision set observed=$2 where id=$1', [id, value])
  else if (action === 'bill') {
    // One final bill includes recovery. Job completion is independently observed.
    await c.query('update decision set bill=$2 where id=$1', [id, value])
    await c.query('update task set used=used+$1,blocked=blocked or $1>0', [
      value - g.maximum,
    ])
  } else return false
  return true
}
try {
  await install()
  await races()
  await money()
} finally {
  await pool.end()
  await server.stop()
}
