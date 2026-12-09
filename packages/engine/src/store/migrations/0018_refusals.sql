-- The refusals of the answers at a gate, counted (see The process in
-- docs/design/tasks-and-process.md). The thread holds one
-- `gate.refused` for each person, and the event that closes the gate carries
-- the counts.

-- One row for each task, gate, entry and person. Every row belongs to its
-- task, so a change takes no lock that a change to another task can want.
-- The rows of an entry end with the change that closes its gate. The table
-- holds names and counts, which are structure, so a removal empties nothing
-- in it.
create table refusals (
  task text not null references tasks (id),
  -- The name of the gate, a gate of the process.
  gate text not null,
  -- The count of the entries of the gate in the task when the answer was
  -- refused: 0 for a gate that the task has not entered yet.
  entry integer not null check (entry >= 0),
  -- The id of the person, and the actor as the first refusal named it.
  person text not null,
  actor jsonb not null,
  count integer not null check (count >= 1),
  primary key (task, gate, entry, person)
);

grant select, insert, delete on refusals to nigel_app;
grant update (count) on refusals to nigel_app;
