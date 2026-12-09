-- A late check of the leases gives each live lease a grace, and the
-- attempts of a runner that is gone end at once (see Runs, runners and
-- workspaces in docs/design/runs-and-sandboxes.md).

-- The graces that late checks gave the newest attempt in a row. A claim and
-- a heartbeat set them back to 0.
alter table runs add column graces integer not null default 0
  check (graces >= 0);

-- The time of the last check of the leases, in one row. Null before the
-- first check. Why a table of its own: no change to a task reads or locks
-- it, and the check writes it after its changes.
create table lease_check (
  one boolean primary key default true check (one),
  checked_at timestamptz
);
insert into lease_check (one) values (true);

grant update (graces) on runs to nigel_app;
grant select on lease_check to nigel_app;
grant update (checked_at) on lease_check to nigel_app;
