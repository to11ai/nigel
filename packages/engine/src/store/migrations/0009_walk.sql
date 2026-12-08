-- The walk of a task along the graph of its process (see The process in
-- docs/design/tasks-and-process.md).

-- The stage at which the course of the task begins: its start, or the stage
-- that a move put it at. Null before the task entered a stage.
alter table tasks add column course text;
-- What became of each stage in the current round: passed, skipped or
-- not_passed, by the name of the stage. A stage without a verdict is open.
alter table tasks add column verdicts jsonb not null default '{}';
-- Why the task needs a decision, while it does. Null in every other state.
alter table tasks add column reason text;
-- The active time of the task: the sum of the attempts that ended, in
-- milliseconds.
alter table tasks add column active_ms bigint not null default 0
  check (active_ms >= 0);

grant update (course, verdicts, reason, active_ms) on tasks to nigel_app;

-- A task that was created before this file stands at its start, the only
-- stage that it entered, and its course begins there.
update tasks set course = stage where course is null and stage is not null;
