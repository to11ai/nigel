-- An owner retries a failed run (see A retry is a decision about the task in
-- docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

-- Whether an owner retried the run: while it is the newest run of its entry,
-- the walk queues a new run of the entry where it would need a decision.
alter table runs add column retried boolean not null default false;

grant update (retried) on runs to nigel_app;
