-- A run keeps which limit its time limit is, so that the engine tells a stop
-- at the limit of the run from one at the limit of the task (see Control at
-- the edges in docs/design/runs-and-sandboxes.md).

-- `run` when the time limit of the newest attempt is the own limit of the
-- run, `task` when it is what the task had left. Null before the first
-- claim.
alter table runs add column time_limit_of text
  check (time_limit_of in ('run', 'task'));

grant update (time_limit_of) on runs to nigel_app;
