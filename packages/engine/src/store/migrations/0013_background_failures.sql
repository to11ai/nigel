-- The attempts of an action in the background that fails (see Tasks and the
-- thread in docs/design/tasks-and-process.md). From this file on, `at` of a
-- row is the time from which a worker may run it.

-- The failed attempts of the row. A row that is written has none.
alter table background add column attempts integer not null default 0
  check (attempts >= 0);
-- Whether the row failed for good. A worker takes no such row until an owner
-- arms it again.
alter table background add column failed boolean not null default false;

grant update (attempts, failed, at) on background to nigel_app;
