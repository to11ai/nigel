// Throwaway coordinator projection. request contains only eligible work. Task
// transactions never touch these tables. As in the reference, the first letter
// identifies the project and tickets give FIFO order within a task.
import { transaction } from './capacity.mjs'

export async function install(pool) {
  await pool.query(`
    create table ready(scope text,recovery boolean,parent text,lane text,
      position int,ticket int,arrival int,primary key(scope,recovery,parent,lane));
    create index next_turn on ready(scope,recovery,parent,position,ticket,lane);
    create index oldest on ready(scope,recovery,parent,arrival);

    create function clear_ready() returns trigger language plpgsql as $$
    begin truncate ready; return null; end $$;
    create trigger clear_ready after truncate on request for each statement execute function clear_ready();

    -- Accept one quota per coordinator batch. Rank just the affected lanes.
    create function enqueue() returns trigger language plpgsql as $$
    begin
      if not exists(select from added) then return null; end if;
      perform 1 from quota where scope=(select distinct scope from added) for update skip locked;
      if not found then raise lock_not_available using message='defer this batch'; end if;
      insert into ready
        select distinct on (a.scope,a.recovery,a.owner) a.scope,a.recovery,left(a.owner,1),a.owner,
          greatest(a.arrival,s.turn),a.ticket,a.arrival
        from added a left join served s on s.scope=a.scope and s.recovery=a.recovery and s.lane=a.owner
        order by a.scope,a.recovery,a.owner,a.ticket
        on conflict(scope,recovery,parent,lane) do update set
          position=excluded.position,ticket=excluded.ticket,arrival=excluded.arrival
          where excluded.ticket<ready.ticket;
      insert into ready
        select a.scope,a.recovery,'',a.project,greatest(h.arrival,s.turn),0,h.arrival
        from (select distinct scope,recovery,left(owner,1) project from added) a
        cross join lateral (select arrival from ready where scope=a.scope and recovery=a.recovery
          and parent=a.project order by arrival limit 1) h
        left join served s on s.scope=a.scope and s.recovery=a.recovery and s.lane=a.project
        on conflict(scope,recovery,parent,lane) do update set
          position=excluded.position,arrival=excluded.arrival where excluded.arrival<>ready.arrival;
      return null;
    end $$;
    create trigger enqueue after insert on request referencing new table as added
      for each statement execute function enqueue();

    -- Grants update served first. A cancellation advances neither clock.
    create function advance() returns trigger language plpgsql as $$
    declare p text:=left(old.owner,1);
    begin
      delete from ready where scope=old.scope and recovery=old.recovery and parent=p
        and lane=old.owner and ticket=old.ticket;
      if not found then return null; end if;
      insert into ready select scope,recovery,p,owner,greatest(arrival,
        (select turn from served where scope=old.scope and recovery=old.recovery and lane=old.owner)),ticket,arrival
        from request where scope=old.scope and recovery=old.recovery and owner=old.owner order by ticket limit 1;
      delete from ready where scope=old.scope and recovery=old.recovery and parent='' and lane=p;
      insert into ready select scope,recovery,'',p,greatest(arrival,
        (select turn from served where scope=old.scope and recovery=old.recovery and lane=p)),0,arrival
        from ready where scope=old.scope and recovery=old.recovery and parent=p order by arrival limit 1;
      return null;
    end $$;
    create trigger advance after delete on request for each row execute function advance();
  `)
}

export async function choose(c, scope) {
  const [q] = (
    await c.query(
      'select streak,turn from quota where scope=$1 for update skip locked',
      [scope],
    )
  ).rows
  if (!q) return null
  for (const recovery of [q.streak < 2, q.streak >= 2]) {
    const [head] = (
      await c.query(
        `select lane,ticket from ready where scope=$1 and recovery=$2 and parent=(
      select lane from ready where scope=$1 and recovery=$2 and parent='' order by position,ticket,lane limit 1)
      order by position,ticket,lane limit 1`,
        [scope, recovery],
      )
    ).rows
    if (!head) continue
    await c.query(
      `insert into served values($1,$2,left($3,1),$4),($1,$2,$3,$4)
      on conflict(scope,recovery,lane) do update set turn=excluded.turn`,
      [scope, recovery, head.lane, q.turn + 1],
    )
    const [r] = (
      await c.query(
        `delete from request where scope=$1 and ticket=$2 and ticket=(
          select ticket from request where scope=$1 and recovery=$3 and owner=$4
          order by ticket limit 1) returning *`,
        [scope, head.ticket, recovery, head.lane],
      )
    ).rows
    if (!r) throw Error('stale eligibility')
    await c.query('update quota set streak=$2,turn=turn+1 where scope=$1', [
      scope,
      recovery ? Math.min(2, q.streak + 1) : 0,
    ])
    return { ...r, turn: q.turn + 1 }
  }
  return null
}

export function indexed(db, scope) {
  return transaction(db, (c) => choose(c, scope))
}
