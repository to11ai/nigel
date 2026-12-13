// Disposable request scheduling experiment. A ticket is one eligible request,
// not a job reservation, an external send or a retry authorisation.
import assert from 'node:assert/strict'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { schema, take, transaction } from './capacity.mjs'
import { choose, indexed, install } from './indexed.mjs'

const server = await startServer()
const pool = new pg.Pool({
  connectionString: server.address,
  max: 4,
  statement_timeout: 5000,
})
const turns = 1200
const owners = ['A1', 'A2', 'B1', 'C1']
async function reset() {
  await pool.query(
    `truncate request,quota,served,lanes;insert into quota(scope,places) values('hot',1),('other',1)`,
  )
}

// Each batch supplies both classes. Project A sends 25 requests per class,
// B and C send four each. Every lane can sustain its fair share.
async function arrive(turn, scope = 'hot') {
  await pool.query(
    `with added as (insert into request(scope,ticket,recovery,owner,arrival)
    select $1,$2::int*100+i+off,off=0,
    case when i<=21 then 'A1' when i<=25 then 'A2' when i<=29 then 'B1' else 'C1' end,
    (select turn from quota where scope=$1)
    from generate_series(1,33) i cross join (values(0),(40)) classes(off) returning scope,recovery,owner)
    insert into lanes select distinct * from added on conflict do nothing`,
    [scope, turn],
  )
}

// The fixture encodes project in the first letter of a task. Service order is
// persisted per quota and class. Fresh arrivals get no credit for idle time.
const scanHeads = `select distinct on (recovery,owner) recovery,owner,left(owner,1) project,ticket,arrival
      from request where scope=$1 order by recovery,owner,ticket`
const indexedHeads = `select l.recovery,l.owner,left(l.owner,1) project,r.ticket,r.arrival
      from lanes l cross join lateral (select ticket,arrival from request
        where scope=l.scope and recovery=l.recovery and owner=l.owner order by ticket limit 1) r
      where l.scope=$1`
async function selectRequest(c, scope, heads = indexedHeads) {
  const [q] = (
    await c.query(
      `select streak,turn from quota where scope=$1 for update skip locked`,
      [scope],
    )
  ).rows
  if (!q) return null
  const [r] = (
    await c.query(
      `with heads as (${heads}), ranks as (
      select *,min(arrival) over(partition by recovery,project) as first_arrival from heads
    ) delete from request where scope=$1 and ticket=(
      select h.ticket from ranks h
      left join served p on p.scope=$1 and p.recovery=h.recovery and p.lane=h.project
      left join served t on t.scope=$1 and t.recovery=h.recovery and t.lane=h.owner
      order by (h.recovery=$2) desc,greatest(h.first_arrival,p.turn),h.project,
        greatest(h.arrival,t.turn),h.ticket limit 1
    ) returning *`,
      [scope, q.streak < 2],
    )
  ).rows
  if (!r) return null
  await c.query(
    `insert into served values($1,$2,left($3,1),$4),($1,$2,$3,$4)
    on conflict(scope,recovery,lane) do update set turn=excluded.turn`,
    [scope, r.recovery, r.owner, q.turn + 1],
  )
  await c.query('update quota set streak=$2,turn=turn+1 where scope=$1', [
    scope,
    r.recovery ? Math.min(q.streak + 1, 2) : 0,
  ])
  return { ...r, turn: q.turn + 1 }
}

function rotate(db, scope) {
  return transaction(db, (c) => selectRequest(c, scope))
}
function scan(db, scope) {
  return transaction(db, (c) => selectRequest(c, scope, scanHeads))
}

function gap(log, match) {
  const hits = log.flatMap((r, i) => (match(r) ? [i + 1] : []))
  return Math.max(
    ...hits.map((hit, i) => hit - (hits[i - 1] ?? 0)),
    log.length - (hits.at(-1) ?? 0),
  )
}

async function run(pick) {
  await reset()
  const log = []
  const start = performance.now()
  for (let i = 0; i < turns; i++) {
    if (i % 12 === 0) await arrive(i)
    const r = await pick(pool, 'hot')
    assert.ok(r)
    log.push(r)
  }
  const counts = owners.map(
    (owner) => log.filter((r) => !r.recovery && r.owner === owner).length,
  )
  console.log(
    pick.name,
    'ordinary A1 A2 B1 C1:',
    counts,
    'elapsed ms:',
    Math.round(performance.now() - start),
  )
  console.log(
    'Longest gaps in total grants for ordinary A B C:',
    ['A', 'B', 'C'].map((p) =>
      gap(log, (r) => !r.recovery && r.owner[0] === p),
    ),
  )
  assert.equal(new Set(log.map((r) => r.ticket)).size, turns)
  assert.equal(log.filter((r) => r.recovery).length, 800)
  // Tickets encode the arrival opportunity even for the FIFO control, which
  // doesn't keep a service clock. Measure one request, not the project gap.
  console.log(
    'Last ordinary ticket age in grants:',
    turns - Math.floor(log.at(-1).ticket / 100),
  )
  assert.equal(
    (await pool.query('select count(*)::int as n from request')).rows[0].n,
    5400,
  )
  return { log, counts }
}

async function concurrent(pick, select) {
  await reset()
  const waves = () =>
    Promise.all(
      ['hot', 'hot', 'hot', 'other'].map((scope) => pick(pool, scope)),
    )
  const log = []
  await transaction(pool, async (c) => {
    await c.query(`select scope from quota where scope='hot' for update`)
    for (let i = 0; i < 120; i++) {
      if (i % 12 === 0) {
        await arrive(i, 'other')
        if (pick === indexed)
          await assert.rejects(arrive(i, 'hot'), { code: '55P03' })
        else await arrive(i, 'hot')
      }
      const rows = await waves()
      assert.deepEqual(rows.slice(0, 3), [null, null, null])
      assert.equal(rows[3].turn, i + 1)
    }
  })
  if (pick === indexed) for (let i = 0; i < 120; i += 12) await arrive(i, 'hot')
  // Lose a selected request before commit. The next worker must get it back.
  const c = await pool.connect()
  await c.query('begin')
  const lost = await select(c, 'hot')
  c.release(true)
  // Wait for the disconnected backend to relinquish the row before measuring.
  await pool.query("select scope from quota where scope='hot' for update")
  for (let i = 0; i < 120; i++) {
    const rows = await waves()
    assert.equal(rows[3].turn, 121 + i)
    assert.ok(rows.slice(0, 3).some(Boolean))
    log.push(...rows.slice(0, 3).filter(Boolean))
  }
  log.sort((a, b) => a.turn - b.turn)
  assert.deepEqual(log[0], lost)
  assert.equal(new Set(log.map((r) => r.ticket)).size, log.length)
  for (const [i, r] of log.entries()) {
    assert.equal(r.turn, i + 1)
    assert.equal(r.recovery, i % 3 !== 2)
  }
  console.log(
    'Locked scope skipped 360 times; other scope served 120 requests before unlock. Recovered',
    log.length,
    'unique grants after rollback.',
  )
}

async function newcomers(pick) {
  await reset()
  await arrive(0)
  await pool.query('delete from request where recovery')
  const log = []
  for (let i = 0; i < 24; i++) {
    // A new task in project A on every turn must not buy extra project turns.
    await pool.query(`with added as (insert into request(scope,ticket,recovery,owner,arrival)
      select scope,100+turn,false,'A-new-'||turn,turn from quota where scope='hot'
      returning scope,recovery,owner) insert into lanes select * from added`)
    log.push(await pick(pool, 'hot'))
  }
  for (const p of ['B', 'C'])
    assert.deepEqual(
      log.flatMap((r, i) => (r.owner.startsWith(p) ? [i + 1] : [])),
      [2, 5, 8, 11].map((i) => (p === 'C' ? i + 1 : i)),
    )
  assert.ok(log.some((r) => r.owner === 'A2'))
  assert.ok(log.some((r) => r.owner.startsWith('A-new-')))
  console.log(
    'Task churn, absent recovery class and draining projects:',
    log.map((r) => r.owner).join(' '),
  )
  return log
}

// Compare against the scanning policy while cancelling and reactivating work.
async function changes(pick) {
  await reset()
  const log = []
  for (let i = 0; i < 10; i++) {
    await arrive(i)
    await transaction(pool, async (c) => {
      await c.query("select scope from quota where scope='hot' for update")
      await c.query(`delete from request where ticket%7=0 or owner=$1`, [
        owners[i % 4],
      ])
    })
    for (let k = 0; k < 17; k++) log.push(await pick(pool, 'hot'))
    if (i === 4 && pick === indexed) {
      // Simulate loss of the projection. Rebuild only from pending requests
      // and committed service history, without consuming another turn.
      await transaction(pool, async (c) => {
        await c.query(`select scope from quota where scope='hot' for update;
          create temporary table pending on commit drop as select * from request;
          truncate request;insert into request select * from pending`)
      })
    }
  }
  for (let i = 0; i < 660; i++) {
    const r = await pick(pool, 'hot')
    if (!r) break
    log.push(r)
  }
  assert.equal((await pool.query('select * from request')).rowCount, 0)
  if (pick === indexed)
    assert.equal((await pool.query('select * from ready')).rowCount, 0)
  return log
}

async function stale() {
  await reset()
  await arrive(0)
  // Point A1 at a later, valid ticket. A mismatch must consume neither the
  // request nor an opportunity, even with a damaged index.
  await pool.query(`update ready set ticket=2 where lane='A1' and recovery`)
  await assert.rejects(indexed(pool, 'hot'), /stale eligibility/)
  assert.equal((await pool.query('select * from request')).rowCount, 66)
  assert.equal((await pool.query('select * from served')).rowCount, 0)
}

async function breadth(size, pick = rotate, projects = 1) {
  await reset()
  const begin = performance.now()
  await pool.query(
    `with added as (insert into request(scope,ticket,recovery,owner,arrival)
    select 'hot',i,false,chr(19968+i%$2)||(i%$1),0 from generate_series(1,8000) i returning scope,recovery,owner)
    insert into lanes select distinct * from added`,
    [size, projects],
  )
  const enqueue = performance.now() - begin
  await pool.query('analyze')
  const ms = []
  const tickets = []
  for (let i = 0; i < 60; i++) {
    const start = performance.now()
    const r = await pick(pool, 'hot')
    ms.push(performance.now() - start)
    tickets.push(r.ticket)
    if (projects === 1) assert.equal(r.ticket, i + 1)
  }
  if (projects > 1)
    assert.equal(new Set(tickets.map((i) => i % projects)).size, 60)
  ms.sort((a, b) => a - b)
  console.log(
    pick.name,
    'enqueue ms',
    enqueue.toFixed(2),
    projects,
    'projects',
    size,
    'tasks, 8000 requests, indexed grants p50/p95 ms:',
    ms[29].toFixed(2),
    ms[56].toFixed(2),
  )
  return tickets
}

try {
  await pool.query(`${schema} alter table request add column owner text,add column arrival int;
    alter table quota add column turn int default 0;
    create table lanes(scope text,recovery boolean,owner text,primary key(scope,recovery,owner));
    create table served(scope text,recovery boolean,lane text,turn int,primary key(scope,recovery,lane));
    create index on request(scope,recovery,owner,ticket) include(arrival)`)
  const control = await run(take)
  assert.ok(control.counts[0] > 200)
  const scanned = await run(scan)
  const { log, counts } = await run(rotate)
  assert.deepEqual(log, scanned.log)
  assert.deepEqual(counts, [67, 67, 133, 133])
  for (const p of ['A', 'B', 'C'])
    assert.ok(gap(log, (r) => !r.recovery && r.owner[0] === p) <= 9)
  for (const owner of owners)
    assert.ok(gap(log, (r) => !r.recovery && r.owner === owner) <= 18)
  await concurrent(rotate, selectRequest)
  const churn = await newcomers(rotate)
  const changing = await changes(scan)
  for (const size of [4, 400, 4000]) await breadth(size)
  const wide = await breadth(4000, rotate, 400)
  await reset()
  await install(pool)
  assert.deepEqual((await run(indexed)).log, log)
  await concurrent(indexed, choose)
  assert.deepEqual(await newcomers(indexed), churn)
  assert.deepEqual(await changes(indexed), changing)
  console.log(
    'Matched',
    changing.length,
    'grants across cancellation, reactivation and rebuild.',
  )
  for (const size of [4, 400, 4000]) await breadth(size, indexed)
  assert.deepEqual(await breadth(4000, indexed, 400), wide)
  await stale()
} finally {
  await pool.end()
  await server.stop()
}
