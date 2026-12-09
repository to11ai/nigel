-- A runner gives a run back, and a run that could not run is tried again
-- after a pause (see Runs, runners and workspaces in
-- docs/design/runs-and-sandboxes.md).

-- The attempts of the run that its runner gave back.
alter table runs add column give_backs integer not null default 0
  check (give_backs >= 0);
-- The time before which no claim takes the queued run, after an attempt that
-- could not run. Null when the run has no such time.
alter table runs add column next_try timestamptz;

grant update (give_backs, next_try) on runs to nigel_app;
