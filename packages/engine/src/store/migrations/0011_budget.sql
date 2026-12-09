-- The limit of the active time of a task that a raise set (see Move, cancel
-- and raise in docs/design/tasks-and-process.md).

-- The limit in milliseconds that the last raise set. Null while no raise
-- set one: the limit is then the budget.duration of the project in the
-- snapshot of the task, or none.
alter table tasks add column time_limit_ms bigint check (time_limit_ms > 0);

grant update (time_limit_ms) on tasks to nigel_app;
