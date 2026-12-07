-- Removal: the content of one event is taken out of the thread, and every
-- copy that the state of the task keeps is emptied (see What the thread
-- proves in docs/design/tasks-and-process.md). The copies of this file are
-- the results of a task and of a run.

alter table events add column removed boolean not null default false;

-- The results of a task by stage, and the list of the copies that removals
-- emptied, in their order.
alter table tasks add column results jsonb not null default '{}';
alter table tasks add column emptied jsonb not null default '[]';

-- The result of a run, null when it has none.
alter table runs add column result jsonb;

grant update (inputs, results, emptied) on tasks to nigel_app;
grant update (result) on runs to nigel_app;
grant update (state) on transcripts to nigel_app;

-- Replaces the payload of the event at `target_position` by the removal mark,
-- sets it as removed, takes its salt away and deletes its references to
-- stored content. It needs a payload.removed event later in the same thread
-- that is not removed itself and that names the cursor of the target, and it
-- builds the mark from the time, the actor and the cursor of that event. Why
-- the cursor and not the reason: the hash of the removal event covers its
-- time and its actor, so the check of a thread can compare the mark with the
-- event that it names, and the reason stays in one place, which a removal of
-- the removal event takes away. It refuses a second call. It runs with the
-- rights of the owner, so the role of the control plane can call it and can
-- still neither update an event nor delete a reference.
create function remove_payload(target_task text, target_position bigint)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  target events%rowtype;
  allowing events%rowtype;
begin
  select * into target from events
   where task = target_task and position = target_position
   for update;
  if not found then
    raise exception 'the task % holds no event at %', target_task, target_position;
  end if;
  if target.removed then
    raise exception 'the payload of the event % of the task % was removed before',
      target.cursor, target_task;
  end if;
  select * into allowing from events
   where task = target_task
     and position > target_position
     and type = 'payload.removed'
     and not removed
     and payload ->> 'cursor' = target.cursor
   order by position
   limit 1;
  if not found then
    raise exception 'no payload.removed event of the task % allows the removal of %',
      target_task, target.cursor;
  end if;
  update events
     set payload = jsonb_build_object('removed', jsonb_build_object(
           'at', to_char(allowing.at at time zone 'UTC',
                         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'by', allowing.actor,
           'cursor', allowing.cursor)),
         removed = true,
         salt = null
   where task = target_task and position = target_position;
  delete from event_contents
   where task = target_task and position = target_position;
end
$$;

revoke all on function remove_payload(text, bigint) from public;
grant execute on function remove_payload(text, bigint) to nigel_app;
