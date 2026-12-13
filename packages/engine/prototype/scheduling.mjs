// Throwaway A: can explicit queue writes preserve project/task rotation and FIFO?
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { transaction } from './capacity.mjs'

const server = await startServer()
const pool = new pg.Pool({
  connectionString: server.address,
  statement_timeout: 5000,
})
const hot = 'a:hot',
  cold = 'a:other'
function item(ticket, owner, recovery = false, due = 0, endpoint = 'e:open') {
  return { ticket, owner, recovery, due, endpoint }
}

async function scenarios() {
  await Promise.all([
    produce(hot, [item(1, 'A1', false, 5), item(3, 'A2')]),
    produce(hot, [item(2, 'A1'), item(4, 'B1')]),
  ])
  assert.equal(await poll(hot, 0), 3)
  assert.equal(await pick(hot), 2)
  await cancel(hot, 3)
  assert.equal(await pick(hot), 4)
  assert.equal(await pick(hot), null)
  assert.equal(await poll(hot, 5), 1)
  assert.equal(await pick(hot), 1)
}

// A producer appends to the durable inbox without touching either quota.
// Admission, not insertion, sets the service clock. No notification required.
const ddl = `
create table quota(scope text primary key, places int, turn int default 0, streak int default 0,
  after_class boolean default false, after_lane text default '', skipped text[] not null default '{}');
create table pending(scope text,ticket int,owner text,recovery boolean,due int,endpoint text,arrival int,
  primary key(scope,ticket));
create index on pending(scope,due,ticket) where arrival is null;
create index on pending(scope,recovery,owner,ticket) include(arrival,endpoint) where arrival is not null;
create table served(scope text,recovery boolean,lane text,last_turn int default 0,primary key(scope,recovery,lane));
create table ready(scope text,recovery boolean,lane text,parent text,pos int,ticket int,arrival int,
 primary key(scope,recovery,lane),foreign key(scope,recovery,lane) references served);
create index on ready(scope,recovery,parent,pos,ticket,lane);
create index on ready(scope,recovery,parent,arrival);
create table grants(scope text,ticket int,endpoint text,primary key(scope,ticket));
create index on grants(endpoint);`

async function reset() {
  await pool.query(`truncate quota,pending,served,ready,grants;
 insert into quota(scope,places) values ('a:hot',10000),('a:other',10000),('e:open',10000),('e:limited',1)`)
}

/** @param {{ticket:number,owner:string,recovery:boolean,due:number,endpoint:string}[]} batch */
function produce(scope, batch) {
  return pool.query(
    `insert into pending select $1,b.* from jsonb_to_recordset($2)
 as b(ticket int,owner text,recovery boolean,due int,endpoint text)`,
    [scope, JSON.stringify(batch)],
  )
}

async function lock(c, keys) {
  return (
    await c.query(
      `select * from quota where scope=any($1) order by scope collate "C" for update skip locked`,
      [keys],
    )
  ).rows
}

// Lanes survive empty queues. The one-letter project convention is shared
// with fairness.mjs. Each refresh reads one indexed head per touched lane.
async function refresh(c, scope, rows) {
  if (!rows.length) return
  const args = [scope, JSON.stringify(rows)]
  const all = `select distinct recovery,owner from jsonb_to_recordset($2) as b(recovery boolean,owner text)`
  const touched = `${all} where length(owner)>1`
  const projects = `select distinct recovery,left(owner,1) as owner from (${all}) b`
  for (const project of [false, true]) {
    const head = project
      ? `select 0 as ticket,arrival from ready where scope=$1 and recovery=b.recovery and parent=b.owner order by arrival limit 1`
      : `select ticket,arrival from pending where scope=$1 and recovery=b.recovery and owner=b.owner and arrival is not null order by ticket limit 1`
    await c.query(
      `with lanes as (${project ? projects : touched}), heads as (
 select s.scope,s.recovery,s.lane,${project ? "''" : 'left(s.lane,1)'} parent,
 greatest(s.last_turn,h.arrival) pos,h.ticket,h.arrival from lanes b
 join served s on s.scope=$1 and s.recovery=b.recovery and s.lane=b.owner
 left join lateral (${head}) h on true),
 cleared as (delete from ready r using heads h where h.ticket is null and
 (r.scope,r.recovery,r.lane)=(h.scope,h.recovery,h.lane))
 insert into ready select * from heads where ticket is not null
 on conflict(scope,recovery,lane) do update set parent=excluded.parent,pos=excluded.pos,ticket=excluded.ticket,arrival=excluded.arrival`,
      args,
    )
  }
}

function poll(scope, now, limit = 64) {
  return transaction(pool, async (c) => {
    const [q] = await lock(c, [scope])
    if (!q) return null
    const { rows } = await c.query(
      `with admitted as (update pending set arrival=$3 where scope=$1 and ticket in
 (select ticket from pending where scope=$1 and arrival is null and due<=$2 order by due,ticket limit $4)
 returning recovery,owner), registered as (insert into served(scope,recovery,lane)
 select $1,recovery,owner from admitted union select $1,recovery,left(owner,1) from admitted on conflict do nothing)
 select distinct recovery,owner from admitted`,
      [scope, now, q.turn, limit],
    )
    await refresh(c, scope, rows)
    return rows.length
  })
}

function cancel(scope, ticket) {
  return transaction(pool, async (c) => {
    if (!(await lock(c, [scope])).length) return null
    const { rows } = await c.query(
      'delete from pending where scope=$1 and ticket=$2 returning recovery,owner',
      [scope, ticket],
    )
    await refresh(c, scope, rows)
    return rows.length
  })
}

// Walk the immutable registry, not a snapshot of ready. The checkpoint and
// the refreshed heads commit together. Project-only entries refresh no task.
async function page(c, scope, size) {
  const [q] = await lock(c, [scope])
  if (!q) return null
  const { rows } = await c.query(
    `select recovery,lane as owner from served where scope=$1 and (recovery,lane)>($2,$3)
 order by recovery,lane limit $4`,
    [scope, q.after_class, q.after_lane, size],
  )
  await refresh(c, scope, rows)
  const last = rows.length === size ? rows.at(-1) : null
  await c.query(
    'update quota set after_class=$2,after_lane=$3 where scope=$1',
    [scope, last?.recovery ?? false, last?.owner ?? ''],
  )
  return { count: rows.length, more: !!last }
}

const next = `select r.ticket,r.lane as owner,r.recovery,p.endpoint,p.arrival from (select * from ready r
 where r.scope=$1 and r.recovery=$2 and r.parent=(select lane from ready where scope=$1 and recovery=$2 and parent=''
 order by pos,ticket,lane limit 1) order by r.pos,r.ticket,r.lane limit 1) r
 left join pending p on p.scope=r.scope and p.ticket=r.ticket and p.owner=r.lane and p.recovery=r.recovery`

// A blocked endpoint can hide a later eligible ticket of the same task.
// Rank the remaining heads from authority on this slower path only.
const fallback = `with heads as (select distinct on (owner) *,left(owner,1) project from pending
 where scope=$1 and recovery=$2 and arrival is not null and endpoint<>all($3) order by owner,ticket),
 ranked as (select *,min(arrival) over(partition by project) oldest from heads)
 select r.* from ranked r join served p on p.scope=$1 and p.recovery=$2 and p.lane=r.project
 join served t on t.scope=$1 and t.recovery=$2 and t.lane=r.owner
 order by greatest(r.oldest,p.last_turn),project,greatest(r.arrival,t.last_turn),ticket limit 1`

async function select(c, scope, reverse = false) {
  const [q] = await lock(c, [scope])
  if (!q) return null
  // One sweep can span transactions. Revisit skipped endpoints after a grant
  // or exhaustion, even if capacity reopened partway through the sweep.
  const blocked = [...q.skipped]
  const limit = blocked.length + 8
  for (const recovery of [q.streak < 2, q.streak >= 2]) {
    while (blocked.length < limit) {
      const [r] = (
        await (blocked.length
          ? c.query(fallback, [scope, recovery, blocked])
          : c.query(next, [scope, recovery]))
      ).rows
      if (!r) break
      if (r.arrival == null) throw Error('stale head')
      await c.query('savepoint pair')
      const pair = [scope, r.endpoint]
      const locks = await lock(c, reverse ? pair.toReversed() : pair)
      if (locks.length === 2) {
        assert.deepEqual(
          locks.map((l) => l.scope),
          pair,
        )
        const [{ account, endpoint }] = (
          await c.query(
            `select (select count(*) from grants where scope=$1)<$3 account,
 (select count(*) from grants where endpoint=$2)<$4 endpoint`,
            [...pair, q.places, locks[1].places],
          )
        ).rows
        if (!account) return null
        if (endpoint) {
          const removed = await c.query(
            `delete from pending where scope=$1 and ticket=$2 and ticket=(select ticket from pending
 where scope=$1 and recovery=$3 and owner=$4 and arrival is not null and endpoint<>all($5) order by ticket limit 1)`,
            [scope, r.ticket, recovery, r.owner, blocked],
          )
          if (!removed.rowCount) throw Error('stale head')
          await c.query(`insert into grants values($1,$2,$3)`, [
            scope,
            r.ticket,
            r.endpoint,
          ])
          await c.query(
            `update served set last_turn=$4 where scope=$1 and recovery=$2 and lane in ($3,left($3,1))`,
            [scope, recovery, r.owner, q.turn + 1],
          )
          await refresh(c, scope, [r])
          await c.query(
            `update quota set turn=turn+1,streak=$2,skipped='{}' where scope=$1`,
            [scope, recovery ? Math.min(q.streak + 1, 2) : 0],
          )
          return r.ticket
        }
      }
      await c.query('rollback to pair')
      blocked.push(r.endpoint)
    }
  }
  if (blocked.length === limit || q.skipped.length) {
    await c.query('update quota set skipped=$2 where scope=$1', [
      scope,
      blocked.length === limit ? blocked : [],
    ])
  }
  return null
}
function pick(scope, reverse = false) {
  return transaction(pool, (c) => select(c, scope, reverse))
}

// Independent scan: group by project, then choose between oldest task heads.
async function replay() {
  await reset()
  let work = [],
    turn = 0,
    streak = 0
  const last = new Map(),
    ordinary = { A1: 0, A2: 0, B1: 0, C1: 0 }
  const owners = ['A1', 'A2', 'B1', 'C1']
  for (let wave = 0; wave < 24; wave++) {
    const batch = Array.from({ length: 66 }, (_, i) => {
      const n = i % 33
      return item(
        100 * wave + i + 1,
        owners[n < 21 ? 0 : n < 25 ? 1 : n < 29 ? 2 : 3],
        i < 33,
        wave + (i % 7 === 0 ? 2 : 0),
      )
    })
    await Promise.all([
      produce(hot, batch.slice(33)),
      produce(hot, batch.slice(0, 33)),
    ])
    work.push(...batch)
    while (await poll(hot, wave)) {}
    for (const r of work) if (r.due <= wave) r.arrival ??= turn
    const victim = work.find((r) => r.owner === owners[wave % 4])
    assert.equal(await cancel(hot, victim.ticket), 1)
    work.splice(work.indexOf(victim), 1)
    for (let j = 0; j < 12; j++) {
      const eligible = work.filter((r) => r.arrival !== undefined)
      const recovery = eligible.some((r) => r.recovery === streak < 2)
        ? streak < 2
        : streak >= 2
      const heads = owners
        .map((owner) =>
          eligible.find((r) => r.owner === owner && r.recovery === recovery),
        )
        .filter(Boolean)
      const groups = Object.groupBy(heads, (r) => r.owner[0])
      const rank = (key) => {
        const arrival = groups[key]
          ? Math.min(...groups[key].map((r) => r.arrival))
          : heads.find((r) => r.owner === key).arrival
        return Math.max(last.get(`${recovery}${key}`) ?? 0, arrival)
      }
      const project = Object.keys(groups)
        .sort()
        .sort((a, b) => rank(a) - rank(b))[0]
      const [winner] = groups[project].sort(
        (a, b) => rank(a.owner) - rank(b.owner) || a.ticket - b.ticket,
      )
      assert.equal(await pick(hot, j % 2 === 1), winner.ticket)
      work.splice(work.indexOf(winner), 1)
      turn++
      last.set(`${recovery}${project}`, turn)
      last.set(`${recovery}${winner.owner}`, turn)
      streak = recovery ? Math.min(2, streak + 1) : 0
      if (!recovery) ordinary[winner.owner]++
    }
  }
  console.log(
    'Reference matched',
    turn,
    'grants, 24 cancellations; ordinary',
    ordinary,
  )
}

async function repair() {
  await reset()
  await produce(hot, [
    item(1, 'A1'),
    item(2, 'A1'),
    item(3, 'A1'),
    item(4, 'B1'),
    item(5, 'C1'),
    item(6, 'D1'),
  ])
  await poll(hot, 0)
  assert.equal(await pick(hot), 1)
  const history = async () =>
    (
      await pool.query(
        `select recovery,lane,last_turn,turn,streak from served join quota using(scope) where scope=$1 and last_turn>0 order by lane`,
        [hot],
      )
    ).rows
  const before = await history()
  await pool.query(
    `update ready set ticket=3 where lane='A1';update ready set pos=-1 where lane='A'`,
  )
  await assert.rejects(pick(hot), /stale head/)
  await pool.query(`update ready set pos=1 where lane='A'`)
  await pool.query(
    `delete from ready where lane in ('B','B1','C'); update ready set ticket=3 where lane='A1';update ready set ticket=999 where lane='D1'`,
  )
  // D wins while A has just had service. Refuse a phantom ticket.
  await assert.rejects(pick(hot), /stale head/)
  const step = () => transaction(pool, (c) => page(c, hot, 2), true)
  await transaction(pool, async (c) => {
    assert.deepEqual(await page(c, hot, 2), { count: 2, more: true })
    // Commit behind the cursor while the coordinator still owns the account.
    await produce(hot, [item(7, 'A0')])
    assert.equal(await poll(hot, 0), null)
  })
  assert.equal(await poll(hot, 0), 1)
  await cancel(hot, 6)
  const checkpoint = async () =>
    (await pool.query(`select after_lane from quota where scope=$1`, [hot]))
      .rows[0].after_lane
  assert.equal(await checkpoint(), 'A1')
  await assert.rejects(
    transaction(
      pool,
      async (c) => {
        await page(c, hot, 2)
        throw Error('interrupt')
      },
      true,
    ),
    /interrupt/,
  )
  assert.equal(await checkpoint(), 'A1')
  const counts = [2]
  const order = []
  for (let i = 0; i < 6; i++) {
    const p = await step()
    counts.push(p.count)
    if (!p.more) break
    if (i === 1) {
      assert.deepEqual(await history(), before)
      order.push(await pick(hot))
    }
  }
  assert.equal(await checkpoint(), '')
  assert.deepEqual(counts, [2, 2, 2, 2, 0])
  for (let i = 0; i < 4; i++) order.push(await pick(hot))
  assert.deepEqual(order, [4, 5, 2, 7, 3])
  assert.equal((await pool.query('select * from ready')).rowCount, 0)
  console.log(
    'Repair registry pages',
    counts,
    'interrupted/resumed; service preserved, order',
    order,
  )
}

async function contention() {
  await reset()
  const limited = (t) => item(t, 'A1', false, 0, 'e:limited')
  await produce(hot, [limited(1), item(2, 'A1'), limited(3), item(4, 'A1')])
  await produce(cold, [limited(5), item(6, 'A1')])
  await poll(hot, 0)
  await poll(cold, 0)
  await transaction(pool, async (c) => {
    await lock(c, [hot])
    assert.equal(await pick(hot, true), null)
    assert.equal(await pick(cold, true), 5)
  })
  assert.equal(await pick(hot), 2)
  await pool.query(`delete from grants where ticket=5`)
  await transaction(pool, async (c) => {
    await lock(c, ['e:limited'])
    assert.equal(await pick(hot, true), 4)
    assert.equal(await pick(hot), null)
    assert.equal(await pick(cold), 6)
  })
  await assert.rejects(
    transaction(pool, async (c) => {
      assert.equal(await select(c, hot, true), 1)
      assert.equal(await pick(hot), null)
      throw Error('rollback')
    }),
    /rollback/,
  )
  await pool.query(`update quota set places=2 where scope='a:hot'`)
  assert.equal(await pick(hot), null)
  assert.deepEqual(
    (await pool.query(`select ticket from grants order by ticket`)).rows.map(
      (r) => r.ticket,
    ),
    [2, 4, 6],
  )
  await pool.query(`update quota set places=3 where scope='a:hot'`)
  assert.equal(await pick(hot), 1)
  assert.equal(await pick(hot), null)
  assert.deepEqual(
    (
      await pool.query(
        `select turn,(select count(*)::int from grants where endpoint='e:limited') held from quota where scope='a:hot'`,
      )
    ).rows,
    [{ turn: 3, held: 1 }],
  )
  await reset()
  await Promise.all([produce(hot, [limited(1)]), produce(cold, [limited(2)])])
  await Promise.all([poll(hot, 0), poll(cold, 0)])
  const race = await Promise.all([pick(hot, true), pick(cold, false)])
  assert.equal(race.filter(Boolean).length, 1)
  assert.deepEqual(
    (
      await pool.query(
        `select (select count(*)::int from pending) waiting,(select count(*)::int from grants) held,sum(turn)::int turns from quota`,
      )
    ).rows,
    [{ waiting: 1, held: 1, turns: 1 }],
  )
  console.log(
    'Busy account/endpoint, reversed locks, saturated account/endpoint and rollback: no partial grants',
  )
}

async function ninthEndpoint() {
  await reset()
  await pool.query(
    `insert into quota(scope,places) select 'e:'||i,0 from generate_series(1,8) i`,
  )
  const batch = Array.from({ length: 8 }, (_, i) =>
    item(i + 1, 'A1', false, 0, `e:${i + 1}`),
  )
  await produce(hot, [...batch, item(9, 'A1')])
  await poll(hot, 0)
  assert.equal(await transaction(pool, (c) => select(c, hot), true), null)
  assert.equal(
    (await pool.query('select turn from quota where scope=$1', [hot])).rows[0]
      .turn,
    0,
  )
  assert.equal(await pick(hot, true), 9)
  await pool.query(`update quota set places=1 where scope='e:1'`)
  assert.equal(await pick(hot), 1)
  console.log(
    'Eight saturated endpoints: resumed on ticket 9, then served reopened ticket 1',
  )
}

async function measure(projects, tasks) {
  await reset()
  const batch = Array.from({ length: 8000 }, (_, i) =>
    item(
      i + 1,
      String.fromCharCode(19968 + ((i + 1) % projects)) + ((i + 1) % tasks),
    ),
  )
  const start = performance.now()
  await produce(hot, batch)
  await poll(hot, 0, 8000)
  const enqueue = performance.now() - start
  await pool.query('analyze')
  const times = [],
    tickets = []
  for (let i = 0; i < 60; i++) {
    const t = performance.now()
    tickets.push(await pick(hot))
    times.push(performance.now() - t)
  }
  assert.equal(
    new Set(tickets.map((t) => (projects > 1 ? t % projects : t))).size,
    60,
  )
  times.sort((a, b) => a - b)
  console.log({
    projects,
    tasks,
    enqueue: enqueue.toFixed(2),
    p50: times[29].toFixed(2),
    p95: times[56].toFixed(2),
  })
}

export {
  cold,
  ddl,
  hot,
  item,
  lock,
  pick,
  poll,
  pool,
  produce,
  refresh,
  reset,
  server,
}

if (import.meta.main)
  try {
    await pool.query(ddl)
    await reset()
    await scenarios()
    await replay()
    await repair()
    await contention()
    await ninthEndpoint()
    for (const n of [4, 400, 4000]) await measure(1, n)
    await measure(400, 4000)
  } finally {
    await pool.end()
    await server.stop()
  }
