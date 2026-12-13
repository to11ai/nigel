// Prototype only. One immutable operation id per intent, never reopened.
export const schema = `
create table quota(scope text primary key, places int, streak int default 0);
create table task(id int primary key, places int, budget int, allowed boolean default true);
create table job(id int primary key, owner int, scope text, bound int,
  phase text default 'requested', cancelled boolean default false, charged int);
create table reservation(id int primary key);
create view held as select j.* from job j join reservation using(id)
  where phase in ('requested','authorised');
create table request(scope text, ticket int, recovery boolean, primary key(scope,ticket));`

export async function transaction(pool, body, disconnect = false, times) {
  const c = await pool.connect()
  const start = performance.now()
  try {
    await c.query('begin isolation level read committed')
    const result = await body(c)
    await c.query('commit')
    times?.push(performance.now() - start)
    return result
  } catch (error) {
    await c.query('rollback')
    throw error
  } finally {
    c.release(disconnect)
  }
}

// The task lock protects local caps, projected charges and dispatch eligibility.
export async function intend(pool, id, scope, owner = id, bound = 1) {
  return transaction(pool, async (c) => {
    await c.query('select id from task where id=$1 for update', [owner])
    const r = await c.query(
      `insert into job(id,owner,scope,bound)
      select $1,t.id,$2,$4 from task t where id=$3 and allowed
      and (select count(*) from job where owner=t.id and phase in ('requested','authorised')) < places
      and (budget is null or ($4::int is not null and $4 +
        (select coalesce(sum(coalesce(charged,bound)),0) from job where owner=t.id and phase <> 'withdrawn') <= budget))
      on conflict do nothing`,
      [id, scope, owner, bound],
    )
    return r.rowCount === 1
  })
}

// Only a coordinator locks a quota. Read occupancy in a NEW statement after
// the lock grant: the statement that waited may have an older snapshot.
export async function reserve(
  pool,
  id,
  disconnect = false,
  times,
  skipBusy = false,
) {
  return transaction(
    pool,
    async (c) => {
      const lock = await c.query(
        `select q.scope from quota q join job j using(scope) where j.id=$1 for update of q ${skipBusy ? 'skip locked' : ''}`,
        [id],
      )
      if (!lock.rowCount) return null
      await c.query(
        `insert into reservation select j.id from job j join quota q using(scope)
      where j.id=$1 and j.phase='requested' and
      (select count(*) from held h where h.scope=j.scope)<q.places on conflict do nothing`,
        [id],
      )
      return (
        (await c.query('select id from held where id=$1', [id])).rowCount === 1
      )
    },
    disconnect,
    times,
  )
}

// Never delete a grant behind a dispatcher's back. A terminal task-local
// transition fences the old id AND removes it from occupancy in one commit.
export async function change(c, id, action, charge = null) {
  await c.query(
    'select id from task where id=(select owner from job where id=$1) for update',
    [id],
  )
  if (action === 'authorise')
    return (
      (
        await c.query(
          `update job j set phase='authorised'
    from task t where j.id=$1 and j.owner=t.id and t.allowed and j.phase='requested'
    and exists(select from reservation where id=j.id)
    and (t.budget is null or (j.bound is not null and
      (select sum(coalesce(charged,bound)) from job where owner=t.id and phase <> 'withdrawn')<=t.budget))`,
          [id],
        )
      ).rowCount === 1
    )
  if (action === 'cancel')
    return (
      (
        await c.query(
          `update job set cancelled=true,
    phase=case when phase='requested' then 'withdrawn' else phase end
    where id=$1 and not cancelled and phase in ('requested','authorised')`,
          [id],
        )
      ).rowCount === 1
    )
  if (action === 'settle')
    return (
      (
        await c.query(
          `update job set phase='settled',charged=$2
    where id=$1 and phase='authorised'`,
          [id, charge],
        )
      ).rowCount === 1
    )
  throw Error(action)
}

// One available request opportunity. A 2:1 burst is an experimental choice.
export async function take(pool, scope) {
  return transaction(pool, async (c) => {
    const [{ streak }] = (
      await c.query('select streak from quota where scope=$1 for update', [
        scope,
      ])
    ).rows
    const [next] = (
      await c.query(
        `delete from request where scope=$1 and ticket=(
      select ticket from request where scope=$1 order by (recovery=$2) desc,ticket limit 1)
      returning *`,
        [scope, streak < 2],
      )
    ).rows
    if (next)
      await c.query('update quota set streak=$2 where scope=$1', [
        scope,
        next.recovery ? Math.min(2, streak + 1) : 0,
      ])
    return next
  })
}
