-- The steering messages of a run, which reach its runner with the reply to
-- a heartbeat until the runner confirms them (see Runs, runners and
-- workspaces in docs/design/runs-and-sandboxes.md).

-- A run and its task, which a row of another table can name together.
alter table runs add constraint runs_task_id unique (task, id);

-- One message: its number within the run, which is the id that the runner
-- sees, its kind and its text. Every row belongs to its task, so a change
-- takes no lock that a change to another task can want.
create table steering (
  task text not null references tasks (id),
  run text not null,
  number integer not null check (number >= 1),
  kind text not null check (kind in ('answers', 'comment', 'redirect')),
  text text not null,
  -- The positions of the events of the task whose text the message holds.
  -- A writer of a message names them. A removal of one of them empties the
  -- text.
  events bigint[] not null default '{}',
  -- The time of the heartbeat that first answered the message, and the time
  -- of the heartbeat in which the runner confirmed it. Both come from the
  -- service of the time.
  handed_at timestamptz,
  delivered_at timestamptz,
  primary key (run, number),
  -- Why the pair: a message of one task never reaches the run of another.
  foreign key (task, run) references runs (task, id)
);

grant select, insert on steering to nigel_app;
grant update (text, handed_at, delivered_at) on steering to nigel_app;
