-- The key of a follow-up is kept in its event alone (see What an agent can
-- do in docs/design/tasks-and-process.md#what-an-agent-can-do).

-- The table held the SHA-256 of each key without a salt, and no removal
-- emptied it. Why it goes: an agent wrote the key, and a reader of the
-- database could hash guesses of a removed key against its digest. The
-- engine finds a key in the follow_up.added events of the task.
drop table follow_ups;
