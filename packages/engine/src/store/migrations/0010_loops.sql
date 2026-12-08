-- The rounds of the loops of a task (see Loops in
-- docs/design/tasks-and-process.md).

-- The round of each loop that the task entered, by the name of the loop. A
-- new entry of a loop starts at round 1 again.
alter table tasks add column rounds jsonb not null default '{}';

grant update (rounds) on tasks to nigel_app;
