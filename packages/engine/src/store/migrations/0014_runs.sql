-- A runner claims a queued run, and the claim starts an attempt with a lease
-- (see Runs, runners and workspaces in docs/design/runs-and-sandboxes.md).

-- The sandbox provider of the environment of the run, which the engine reads
-- from the snapshot when it queues the run. A claim filters by it.
alter table runs add column provider text;
-- The runner that holds the newest attempt, null while none does.
alter table runs add column holder text;
-- The time at which the lease of the newest attempt runs out.
alter table runs add column deadline timestamptz;
-- What the newest attempt used, in the form of the usage of run.ended. Null
-- before the first attempt.
alter table runs add column usage jsonb;
-- The queued runs that a claim reads, in its order.
create index runs_queued on runs (task, id) where state = 'queued';

grant update (holder, deadline, usage) on runs to nigel_app;
