// A2–A5. Disposable PostgreSQL. Compare the original search against live admission.
import assert from 'node:assert/strict'
import { transaction } from './capacity.mjs'
import {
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
} from './scheduling.mjs'

async function setup(n, closed, places = 1) {
  await reset()
  await pool.query('update quota set places=$1 where scope=$2', [places, hot])
  await pool.query(
    `insert into quota(scope,places) select 'e:'||i,case when i<=$2 then 0 else 1 end from generate_series(1,$1) i`,
    [n, closed],
  )
}
const batch = (n, start = 1, recovery = true) =>
  Array.from({ length: n }, (_, i) =>
    item(start + i, 'A1', recovery, 0, `e:${start + i}`),
  )
const current = async () =>
  (await pool.query('select * from quota where scope=$1', [hot])).rows[0]
async function churn(run) {
  await setup(96, 96)
  let idle = 0,
    ordinary = 1000,
    waiting = false
  for (let wave = 0; wave < 12; wave++) {
    await pool.query('delete from pending where recovery')
    await Promise.all([
      produce(hot, batch(8, 8 * wave + 1)),
      waiting ? null : produce(hot, [item(ordinary, 'B1')]),
    ])
    await poll(hot, 0)
    assert.equal((await pool.query('select ticket from pending')).rowCount, 9)
    const grant = await run(hot)
    waiting = !grant
    if (waiting) idle++
    else assert.equal(grant, ordinary++)
    await pool.query('delete from grants')
  }
  const q = await current()
  console.log(run.name, { idle, turn: q.turn, skipped: q.skipped.length })
  return idle
}

// A bounded population scan is the comparison point for a future indexed selector.
// The keyset cursor only rotates probes after contention. Recheck the first head
// on every pass. A high-water ticket keeps arrivals from extending a sweep.
const ddl2 = `alter table quota add column progress jsonb default '{}';
alter table pending add column critical boolean default false, add column expiry int;
create table deadline(id int primary key,expires int,available int,warned int,escalated int);`
const scan = `select p.*,q.places, t.last_turn as taskturn, j.last_turn as projectturn,
 (select count(*) from grants g where g.endpoint=p.endpoint)<q.places as room
 from pending p join quota q on p.endpoint=q.scope
 join served t on t.scope=p.scope and t.lane=p.owner and t.recovery=p.recovery
 join served j on j.scope=p.scope and j.lane=left(p.owner,1) and j.recovery=p.recovery
 where p.scope=$1 and p.arrival is not null limit 1025`
const kind = (r) =>
  r.critical ? 'critical' : r.recovery ? 'recovery' : 'ordinary'
const order = (q) =>
  q.streak < 2
    ? ['critical', 'recovery', 'ordinary']
    : ['critical', 'ordinary', 'recovery']
function ranked(rows, k) {
  const group = rows.filter((r) => r.room && kind(r) === k)
  const first = new Map()
  for (const r of group) {
    const p = r.owner[0]
    first.set(p, Math.min(first.get(p) ?? Infinity, r.arrival))
    first.set(r.owner, Math.min(first.get(r.owner) ?? Infinity, r.arrival))
  }
  const project = (r) => Math.max(first.get(r.owner[0]), r.projectturn)
  const task = (r) => Math.max(r.taskturn, first.get(r.owner))
  return group.sort(
    (a, b) =>
      project(a) - project(b) ||
      a.owner[0].localeCompare(b.owner[0]) ||
      task(a) - task(b) ||
      a.owner.localeCompare(b.owner) ||
      (k === 'recovery'
        ? (a.expiry ?? Infinity) - (b.expiry ?? Infinity)
        : 0) ||
      a.ticket - b.ticket,
  )
}
const stats = { rows: 0, probes: 0, miss: 0, stale: 0, ms: [], peak: 0 }
async function choose(c, q, rows, orderedLock) {
  for (const k of order(q)) {
    const list = ranked(rows, k)
    if (orderedLock) {
      if (!list.length) continue
      stats.probes++
      // Compare the cursor with a single bounded, rank-ordered database scan.
      const [ep] = (
        await c.query(
          `select q.* from unnest($1::text[]) with ordinality x(endpoint,pos)
        join quota q on q.scope=x.endpoint order by x.pos limit 1 for update of q skip locked`,
          [list.map((r) => r.endpoint)],
        )
      ).rows
      if (!ep) continue
      const {
        rows: [{ n }],
      } = await c.query(
        'select count(*)::int n from grants where endpoint=$1',
        [ep.scope],
      )
      if (n < ep.places) return list.find((r) => r.endpoint === ep.scope)
      continue
    }
    const cursor = q.progress[k]
    const end = cursor?.end ?? Math.max(0, ...list.map((r) => r.ticket))
    const tail = cursor
      ? list
          .filter((r) => r.ticket > cursor.after && r.ticket <= end)
          .sort((a, b) => a.ticket - b.ticket)
      : []
    const page = cursor
      ? [list[0], ...tail.slice(0, 7)].filter(Boolean)
      : list.slice(0, 8)
    for (const r of new Set(page)) {
      stats.probes++
      const [ep] = await lock(c, [r.endpoint])
      if (!ep) continue
      if (
        (
          await c.query(
            'select count(*)::int n from grants where endpoint=$1',
            [r.endpoint],
          )
        ).rows[0].n >= ep.places
      )
        continue
      delete q.progress[k]
      return r
    }
    if (!cursor && list.length > 8) q.progress[k] = { after: 0, end }
    else if (tail.length > 7) q.progress[k] = { after: tail[6].ticket, end }
    else delete q.progress[k]
  }
}
async function admit(
  scope,
  hint = null,
  disconnect = false,
  orderedLock = true,
  tick = 0,
) {
  let start
  const result = await transaction(
    pool,
    async (c) => {
      const [q] = await lock(c, [scope])
      if (!q) {
        stats.miss++
        return null
      }
      start = performance.now()
      if (
        (
          await c.query('select count(*)::int n from grants where scope=$1', [
            scope,
          ])
        ).rows[0].n >= q.places
      )
        return null
      const { rows } = await c.query(scan, [scope])
      assert.ok(rows.length <= 1024)
      stats.rows += rows.length
      // Suppress distant deadline preference only in this decision's snapshot.
      for (const r of rows) if (r.expiry > tick + 10) r.expiry = null
      // All ready classes are read at the same coordinated selection point.
      const r = await choose(c, q, rows, orderedLock)
      if (hint !== null && hint !== r?.ticket) {
        stats.stale++
        return null
      }
      if (r) {
        assert.equal(
          (
            await c.query('delete from pending where scope=$1 and ticket=$2', [
              scope,
              r.ticket,
            ])
          ).rowCount,
          1,
        )
        await c.query('insert into grants values($1,$2,$3)', [
          scope,
          r.ticket,
          r.endpoint,
        ])
        await c.query(
          'update served set last_turn=$4 where scope=$1 and recovery=$2 and lane in ($3,left($3,1))',
          [scope, r.recovery, r.owner, ++q.turn],
        )
        await refresh(c, scope, [r])
        if (!r.critical) q.streak = r.recovery ? Math.min(2, q.streak + 1) : 0
      }
      await c.query(
        'update quota set progress=$2,turn=$3,streak=$4 where scope=$1',
        [scope, q.progress, q.turn, q.streak],
      )
      return r?.ticket ?? null
    },
    disconnect,
  )
  if (start) stats.ms.push(performance.now() - start)
  return result
}

async function discovery() {
  for (const n of [1, 10, 100, 1000]) {
    const summary = []
    for (const closed of new Set([
      0,
      Math.floor(n / 2),
      Math.floor(n * 0.9),
      n - 1,
      n,
    ])) {
      await setup(n, closed)
      await produce(hot, [...batch(n), item(2000, 'B1')])
      await poll(hot, 0, 1024)
      if (closed === 0) {
        const plan = (
          await pool.query(`explain (analyze,format json) ${scan}`, [hot])
        ).rows[0]['QUERY PLAN'][0].Plan
        function visits(node) {
          const own = node['Relation Name']
            ? node['Actual Loops'] *
              (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0))
            : 0
          return (
            own + (node.Plans ?? []).reduce((total, p) => total + visits(p), 0)
          )
        }
        console.log(
          'A2 open, candidates and approximate relation rows visited',
          plan['Actual Rows'],
          visits(plan),
        )
      }
      const times = []
      for (let i = 0; i < 5; i++) {
        await pool.query('update quota set streak=0 where scope=$1', [hot])
        const wanted = closed === n ? 2000 : closed + 1
        assert.equal(await admit(hot), wanted)
        times.push(stats.ms.at(-1))
        await pool.query('delete from grants')
        await produce(hot, [
          wanted === 2000 ? item(2000, 'B1') : batch(1, wanted)[0],
        ])
        await poll(hot, 0)
      }
      summary.push([closed, Number(times.sort((a, b) => a - b)[2].toFixed(2))])
    }
    console.log(
      'A2 endpoints, [unavailable, median coordination ms]',
      n,
      summary,
    )
  }
  await setup(100, 0)
  await produce(hot, batch(100))
  await poll(hot, 0, 100)
  await produce(cold, [item(2000, 'D1')])
  await poll(cold, 0)
  await transaction(pool, async (c) => {
    await lock(
      c,
      batch(99).map((r) => r.endpoint),
    )
    assert.equal(await admit(cold), 2000)
    let size = 0
    for (let i = 1; i <= 16; i++) {
      const ticket = await admit(hot, null, true, false)
      const q = await current()
      size = Math.max(size, JSON.stringify(q.progress).length)
      if (ticket) {
        assert.equal(ticket, 100)
        console.log('A2 contention, passes and peak cursor bytes', i, size)
        return
      }
      assert.equal(q.turn, 0)
    }
    assert.fail('open endpoint was never reached')
  })
  await pool.query('delete from grants')
  await produce(hot, batch(1, 100))
  await poll(hot, 0)
  await transaction(pool, async (c) => {
    await lock(
      c,
      batch(99).map((r) => r.endpoint),
    )
    assert.equal(await admit(hot, null, false, true), 100)
  })
  // Reopen ticket 2 while ticket 1 stays locked and a later ticket fits.
  for (const ordered of [false, true]) {
    await setup(16, 0)
    await produce(hot, batch(16))
    await poll(hot, 0)
    await transaction(pool, async (c) => {
      await lock(c, ['e:1'])
      await transaction(pool, async (other) => {
        await lock(
          other,
          batch(15, 2).map((r) => r.endpoint),
        )
        for (let i = 0; i < 2; i++)
          assert.equal(await admit(hot, null, true, ordered), null)
      })
      const winner = await admit(hot, null, true, ordered)
      console.log(
        'A2 reopening: oldest lockable 2, ordered scan',
        ordered,
        'winner',
        winner,
      )
      if (ordered) assert.equal(winner, 2)
    })
  }
}

async function contention() {
  pool.on('acquire', () => {
    stats.peak = Math.max(stats.peak, pool.totalCount - pool.idleCount)
  })
  for (const speculative of [false, true]) {
    await setup(100, 0, 100)
    await produce(hot, batch(100))
    await poll(hot, 0, 100)
    Object.assign(stats, {
      rows: 0,
      probes: 0,
      miss: 0,
      stale: 0,
      ms: [],
      peak: 0,
    })
    const start = performance.now()
    const grants = new Set()
    for (let wave = 0; wave < 24; wave++) {
      // A barrier forces eight independent workers to see the same pre-admission state.
      const hints = await Promise.all(
        Array.from({ length: 8 }, async () => {
          if (!speculative)
            return (
              await pool.query(
                'select scope from pending where scope=$1 limit 1',
                [hot],
              )
            ).rows[0].scope
          const { rows } = await pool.query(scan, [hot])
          stats.rows += rows.length
          return ranked(rows, 'recovery')[0].ticket
        }),
      )
      const work = hints.map((h) => admit(hot, speculative ? h : null))
      for (const t of await Promise.all(work))
        if (t) {
          assert.ok(!grants.has(t))
          grants.add(t)
        }
    }
    assert.equal(grants.size, (await current()).turn)
    assert.ok(grants.size >= 24)
    const { ms, ...counts } = stats
    console.log('A3', speculative ? 'request' : 'scope', {
      grants: grants.size,
      ...counts,
      msHeldP95: ms.sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1],
      elapsed: Math.round(performance.now() - start),
    })
    const old = (await pool.query(scan, [hot])).rows
    const stale = ranked(old, 'recovery')[0].ticket
    assert.equal(await admit(hot), stale)
    assert.equal(await admit(hot, stale), null)
    assert.equal((await current()).turn, grants.size + 1)
  }
}

async function priority() {
  await setup(16, 0)
  await produce(hot, [...batch(16), item(99, 'B1')])
  await poll(hot, 0)
  await transaction(pool, async (c) => {
    await lock(
      c,
      batch(16).map((r) => r.endpoint),
    )
    assert.equal(await admit(hot, null, true), 99)
  })
  await pool.query('delete from grants')
  assert.equal(await admit(hot), 1)
  // Rotate actual occupancy, with no release notification. The pre-read must
  // not determine which request gets the last place after a provider change.
  await setup(100, 0)
  await produce(hot, [...batch(100), item(101, 'B1')])
  await poll(hot, 0, 1024)
  for (let i = 0; i < 60; i++) {
    const open = ((i * 17) % 100) + 1
    await pool.query('delete from grants')
    await pool.query(
      `insert into grants select $1,i,'e:'||i from generate_series(1,100) i where i<>$2`,
      [cold, open],
    )
    const wanted = i % 3 === 2 ? 101 : open
    assert.equal(await admit(hot), wanted)
    await produce(hot, wanted === 101 ? [item(101, 'B1')] : batch(1, open))
    await poll(hot, 0)
  }
  console.log(
    'A4 rotating 99 occupied endpoints, 60 grants, 20 protected ordinary turns',
  )
  for (const run of [pick, admit]) {
    await setup(8, 8)
    await produce(hot, batch(8, 1, false))
    await poll(hot, 0)
    assert.equal(await run(hot), null)
    await pool.query(`update quota set places=1 where scope='e:1'`)
    await produce(hot, [item(9, 'A1'), item(10, 'B1', true, 0, 'e:1')])
    await poll(hot, 0)
    const winner = await run(hot)
    assert.equal(winner, run === pick ? 9 : 10)
    console.log('A4 reopened last place', run.name, winner)
  }
  await setup(1, 0)
  await produce(
    hot,
    Array.from({ length: 90 }, (_, i) => item(i + 1, 'A1', i < 60)),
  )
  await poll(hot, 0, 100)
  for (let i = 0; i < 90; i++) {
    const t = await admit(hot)
    assert.equal(
      t,
      i % 3 === 2 ? 61 + Math.floor(i / 3) : i + 1 - Math.floor(i / 3),
    )
    await pool.query('delete from grants')
  }
  await setup(1, 0)
  await produce(hot, [
    item(1, 'A1', true),
    item(2, 'A1', true),
    item(3, 'B1'),
    item(4, 'C1', true),
  ])
  await poll(hot, 0)
  await pool.query(
    `update pending set critical=ticket=4, expiry=case when ticket=2 then 5 else 10 end;update quota set streak=2`,
  )
  for (const t of [4, 3, 2, 1]) {
    assert.equal(await admit(hot), t)
    await pool.query('delete from grants')
  }
  await setup(1, 1)
  await produce(hot, batch(1))
  await poll(hot, 0)
  await pool.query(
    'update pending set critical=true;insert into deadline values(1,10,20,null,null)',
  )
  const tick = (now) =>
    pool.query(
      `update deadline set warned=coalesce(warned,case when available>=expires then $1::int end),escalated=coalesce(escalated,case when expires<=$1 then $1 end) returning *`,
      [now],
    )
  await transaction(pool, async (c) => {
    assert.equal(await admit(hot), null)
    await lock(c, [hot])
    assert.equal((await tick(1)).rows[0].warned, 1)
    assert.equal((await tick(9)).rows[0].escalated, null)
    assert.equal((await tick(10)).rows[0].escalated, 10)
    assert.equal((await tick(15)).rows[0].escalated, 10)
  })
  assert.equal((await current()).turn, 0)
  console.log(
    'A4 60 recovery, 30 ordinary; critical before protected ordinary; warning 1, escalation 10, no provider grant',
  )
}
// A5: ten ticks is illustrative. Each poll has its own ticket; expiry belongs
// to the operation. A retry keeps the same ticket until the grant commits.
async function deadlines() {
  for (const [remaining, expected] of [
    [11, 1],
    [10, 2],
    [1, 2],
  ]) {
    await setup(2, 0)
    await produce(hot, batch(2))
    await poll(hot, 0)
    await pool.query('update pending set expiry=$1 where ticket=2', [remaining])
    assert.equal(await admit(hot), expected)
  }
  await setup(2, 0)
  await produce(hot, batch(2))
  await poll(hot, 0)
  await pool.query('update pending set expiry=8')
  await transaction(pool, async (c) => {
    await lock(c, ['e:1', 'e:2'])
    assert.equal(await admit(hot), null)
  })
  assert.equal(await admit(hot, null, true), 1)
  await pool.query('delete from grants')
  await produce(hot, [item(3, 'A1', true, 0, 'e:1')])
  await poll(hot, 1)
  await pool.query('update pending set expiry=8')
  assert.equal(await admit(hot), 2)
  for (const remaining of [11, 10]) {
    await setup(2, 0)
    await produce(hot, batch(1))
    let skipped = 0
    for (let tick = 0; tick < 40; tick++) {
      await produce(hot, [item(tick + 2, 'A1', true, 0, 'e:2')])
      await poll(hot, tick)
      await pool.query('update pending set expiry=$1 where ticket=$2', [
        tick + remaining,
        tick + 2,
      ])
      const t = await admit(hot, null, tick === 20, true, tick)
      await pool.query('delete from grants')
      if (t === 1) break
      assert.equal(t, tick + 2)
      skipped++
    }
    assert.equal(skipped, remaining === 11 ? 0 : 40)
    if (skipped) assert.equal(await admit(hot), 1)
    console.log(
      'A5 ticks to expiry, overtakes before FIFO service',
      remaining,
      skipped,
    )
  }
}
try {
  await pool.query(ddl + ddl2)
  await deadlines()
  assert.equal(await churn(pick), 12)
  assert.equal(await churn(admit), 0)
  await discovery()
  await contention()
  await priority()
} finally {
  await pool.end()
  await server.stop()
}
