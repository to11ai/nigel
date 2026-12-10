-- The questions that an agent asks with `ask` (see What an agent can do in
-- docs/design/tasks-and-process.md#what-an-agent-can-do).

-- One question: its number within its task, which counts up from 1 over all
-- the runs of the task, the run that asked it, its text and its state. Every
-- row belongs to its task, so a change takes no lock that a change to
-- another task can want. A removal of its `question.asked` empties the text,
-- and the number, the run and the state stay.
create table questions (
  task text not null references tasks (id),
  number integer not null check (number >= 1),
  run text not null,
  text text not null,
  state text not null check (state in ('open', 'answered', 'skipped', 'closed')),
  primary key (task, number),
  -- Why the pair: a question of one task never belongs to the run of
  -- another.
  foreign key (task, run) references runs (task, id)
);

grant select, insert on questions to nigel_app;
grant update (text) on questions to nigel_app;
