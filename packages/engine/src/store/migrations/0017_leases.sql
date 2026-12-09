-- A heartbeat renews the lease of an attempt, and the check of the leases
-- ends an attempt whose deadline has passed (see Runs, runners and
-- workspaces in docs/design/runs-and-sandboxes.md).

-- The active time of the newest attempt that its last heartbeat reported.
-- A claim sets it back to 0. Why not in active_ms: that holds what ended
-- attempts counted, and a heartbeat counts nothing.
alter table runs add column reported_ms bigint not null default 0
  check (reported_ms >= 0);
-- The attempts of the run whose lease ran out.
alter table runs add column lost_attempts integer not null default 0
  check (lost_attempts >= 0);
-- The held runs that the check of the leases reads, by their deadline.
create index runs_held on runs (deadline) where holder is not null;

grant update (reported_ms, lost_attempts) on runs to nigel_app;
