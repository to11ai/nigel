-- Creating a task and where it stands in its process (see The process in
-- docs/design/tasks-and-process.md). The number of a task is taken from the
-- counter of its project under the lock of the project row, and never from a
-- counter of the database.

-- The number of the newest task of the project, 0 before the first one.
alter table projects add column last_number integer not null default 0
  check (last_number >= 0);

-- The labels of a task. They are set when it is created and never change.
alter table tasks add column labels jsonb not null default '[]';
-- The stage at which the task stands: the innermost one, so a stage inside a
-- loop and not the loop. Null before the task entered a stage.
alter table tasks add column stage text;
-- The count of the entries of each stage, by its name.
alter table tasks add column visits jsonb not null default '{}';

-- One time that a task entered a stage. Its key is random, 32 bytes as hex,
-- and every run of the entry carries it.
create table entries (
  task text not null references tasks (id),
  stage text not null,
  number integer not null check (number >= 1),
  key text not null check (key ~ '^[0-9a-f]{64}$'),
  primary key (task, stage, number)
);

-- What the walk reads of a run: its state, its kind, its entry and the key of
-- the entry, why it ended, its active time, and whether it is known to be
-- over.
alter table runs add column state text not null default 'queued' check (
  state in ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'cancelled')
);
alter table runs add column kind text check (kind in ('agent', 'action'));
alter table runs add column entry integer check (entry >= 1);
alter table runs add column key text check (key ~ '^[0-9a-f]{64}$');
alter table runs add column reason text;
alter table runs add column active_ms bigint not null default 0
  check (active_ms >= 0);
alter table runs add column over boolean not null default false;

grant update (last_number) on projects to nigel_app;
grant update (stage, visits) on tasks to nigel_app;
grant select, insert on entries to nigel_app;
grant update (state, reason, active_ms, over) on runs to nigel_app;
