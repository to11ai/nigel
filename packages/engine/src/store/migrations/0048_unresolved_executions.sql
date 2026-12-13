-- A claim already identifies an execution while the run has a holder.
-- Keep only work that outlives that ownership, even across later attempts.
create table unresolved_executions (
  run text not null references runs (id),
  attempt integer not null check (attempt > 0),
  termination_pending boolean not null,
  cleanup_pending boolean not null,
  check (termination_pending or cleanup_pending),
  primary key (run, attempt)
);

grant select, insert on unresolved_executions to nigel_app;
