-- A removal of a file reaches every stored list that names it, even for
-- an action or an attempt whose prompt was deleted before.

-- Replaces the payload of the event at `target_position` by the removal mark,
-- sets it as removed, takes its salt away and deletes its references to
-- stored content. It needs a payload.removed event later in the same thread
-- that is not removed itself and that names the cursor of the target, and it
-- builds the mark from the time, the actor and the cursor of that event. Why
-- the cursor and not the reason: the hash of the removal event covers its
-- time and its actor, so the check of a thread can compare the mark with the
-- event that it names, and the reason stays in one place, which a removal of
-- the removal event takes away. It refuses a second call.
--
-- It also deletes the reference of each run.spec that the member `prompts`
-- of that event names by its run and its attempt, to the prompt of that
-- run.spec, when the run.spec lists the target among the events of its
-- prompt. Why that condition: the function then takes away no prompt that
-- did not hold the removed text.
--
-- It runs with the rights of the owner, so the role of the control plane
-- can call it and can still neither update an event nor delete a reference.
create or replace function remove_payload(target_task text, target_position bigint)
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
  delete from event_contents r
   using events s,
         jsonb_array_elements(coalesce(allowing.payload -> 'prompts', '[]'::jsonb)) p
   where s.task = target_task
     and s.type = 'run.spec'
     and not s.removed
     and s.run = p ->> 'run'
     and s.attempt = (p ->> 'attempt')::integer
     and s.payload -> 'events' ? target.cursor
     and r.task = s.task
     and r.position = s.position
     and r.digest = s.payload -> 'prompt' ->> 'digest';
  if target.type = 'artifact.added' and target.payload ? 'path' then
    delete from event_contents r
     using events s
     where s.task = target_task and s.type = 'run.spec' and not s.removed
       and s.payload -> 'events' ? target.cursor
       and r.task = s.task and r.position = s.position
       and r.digest = s.payload -> 'files' ->> 'digest';
  end if;
end
$$;
