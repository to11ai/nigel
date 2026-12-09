-- A runner appends the events of a run in batches, and a batch is stored
-- once for its run and its key (see The event contract in
-- docs/design/tasks-and-process.md#the-event-contract).

-- The key of each batch that was stored for a run. A repeat of the key
-- stores nothing.
create table batches (
  run text not null references runs (id),
  key text not null,
  task text not null references tasks (id),
  primary key (run, key)
);

-- The agent messages and tool calls that the newest attempt of the run
-- stored. A claim sets it back to 0.
alter table runs add column messages integer not null default 0
  check (messages >= 0);

grant select, insert on batches to nigel_app;
grant update (messages) on runs to nigel_app;
