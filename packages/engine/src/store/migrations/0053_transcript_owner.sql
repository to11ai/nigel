-- Why the pair: removal finds transcripts by run and retention by task.
-- Both must hold the lock of the same task when they change a row.
alter table transcripts
  drop constraint transcripts_run_fkey,
  add foreign key (task, run) references runs (task, id);
