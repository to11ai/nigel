-- Retention: the time at which retention deleted the stream events of a task,
-- and the one function of the database that deletes them (see Retention in
-- docs/design/tasks-and-process.md#what-the-thread-proves).

-- Null while the stream events of the task are kept. Only
-- delete_stream_events writes it.
alter table tasks add column stream_deleted_at timestamptz;

-- Deletes every stream event of a task that has ended, with the references of
-- those events, and returns their number. It needs the newest
-- retention.applied event of the task and a task that is finished or
-- cancelled, and it refuses a task whose stream events were deleted before.
-- It refuses a task of which an attempt is open: only the end of an attempt
-- holds the number and the last hash of its output, and a cancelled task can
-- still hold an open attempt.
-- It reads no clock: the time that it writes into the task is the time of
-- that event. Why a function of the owner: the role of the control plane may
-- not delete an event, and this function is the one way to delete the output
-- of a task, which only the event of the thread allows.
create function delete_stream_events(target text) returns integer
  language plpgsql
  security definer
  set search_path = pg_catalog, public, pg_temp
as $$
declare
  ended text;
  deleted_at timestamptz;
  allowed timestamptz;
  deleted integer;
begin
  select state, stream_deleted_at into ended, deleted_at
    from tasks where id = target for update;
  if not found then
    raise exception 'no task has the id %', target;
  end if;
  if ended not in ('finished', 'cancelled') then
    raise exception 'the task % has not ended: it is %', target, ended;
  end if;
  if deleted_at is not null then
    raise exception 'the stream events of the task % were deleted before', target;
  end if;
  if exists (select 1 from runs where task = target and stream_open) then
    raise exception 'an attempt of the task % is open', target;
  end if;
  select at into allowed from events
   where task = target and type = 'retention.applied'
   order by position desc limit 1;
  if not found then
    raise exception 'the task % holds no retention.applied event', target;
  end if;

  update tasks set stream_deleted_at = allowed where id = target;
  delete from event_contents
   where task = target
     and position in (select position from events
                       where task = target and class = 'stream');
  delete from events where task = target and class = 'stream';
  get diagnostics deleted = row_count;
  return deleted;
end
$$;

revoke all on function delete_stream_events(text) from public;
grant execute on function delete_stream_events(text) to nigel_app;
