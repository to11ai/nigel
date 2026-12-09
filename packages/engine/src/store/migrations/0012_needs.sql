-- The tasks that a task needs, and the actions in the background that a
-- worker claims (see Tasks and the thread in docs/design/tasks-and-process.md).

-- The ids of the tasks of the project that the task needs. They are set when
-- the task is created and never change.
alter table tasks add column needs jsonb not null default '[]';
-- The blocked tasks that need a task, which the end of that task looks up.
create index tasks_blocked_needs on tasks using gin (needs)
  where state = 'blocked';

-- An action in the background: a row that names the task, the kind of the
-- action and a key. The transaction that runs it deletes it, wanted or not.
-- Why no reference to tasks: the change to another task writes the row, and
-- a reference would make it wait for the lock of the task of the row.
create table background (
  task text not null,
  kind text not null check (kind in ('unblock')),
  key text not null check (key <> ''),
  -- The time of the change that wrote the row. A worker takes the oldest.
  at timestamptz not null,
  primary key (task, kind, key)
);
create index background_at on background (at);

grant select, insert, delete on background to nigel_app;
