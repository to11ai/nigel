-- Why a trigger of the owner: the control plane can end an attempt but
-- cannot delete a batch key independently of that change.
create function delete_attempt_batches() returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from batches where run = old.id;
  return null;
end
$$;

revoke all on function delete_attempt_batches() from public;

-- Both running and waiting pass the state check of the attempt fence.
create trigger attempt_ended after update of state on runs
  for each row when (old.state in ('running', 'waiting')
                 and new.state not in ('running', 'waiting'))
  execute function delete_attempt_batches();

-- Older keys name no attempt. Keep all keys of a live run until it ends.
delete from batches using runs
  where batches.run = runs.id and runs.state not in ('running', 'waiting');
