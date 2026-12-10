-- An agent records a follow-up with a key that is unique within its task
-- (see What an agent can do in
-- docs/design/tasks-and-process.md#what-an-agent-can-do).

-- The SHA-256 of the key of each follow-up of a task, as 64 hex characters.
-- A repeat of the key appends nothing. Why the digest and not the key: an
-- agent wrote the key, and a removal of the event must leave it in no table,
-- while a repeat after the removal still finds the follow-up.
create table follow_ups (
  task text not null references tasks (id),
  key_digest text not null check (key_digest ~ '^[0-9a-f]{64}$'),
  primary key (task, key_digest)
);

grant select, insert on follow_ups to nigel_app;
