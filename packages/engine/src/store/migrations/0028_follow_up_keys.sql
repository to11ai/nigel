-- The key of a follow-up is kept in its event alone (see What an agent can
-- do in docs/design/tasks-and-process.md#what-an-agent-can-do).

-- The table held the SHA-256 of each key without a salt, and no removal
-- emptied it. Why it goes: an agent wrote the key, and a reader of the
-- database could hash guesses of a removed key against its digest. The
-- engine finds a key in the follow_up.added events of the task.
drop table follow_ups;

-- The follow-ups of a task, which add_follow_up reads under the lock of the
-- task: whether a key is taken, and how many the task holds. Why an index of
-- their own: without it both reads walk every event of the task, and a task
-- can hold many thousands of stream events. Why the task alone and not the
-- key: a task holds at most 50 follow-ups, and an index over the key would
-- hold a second copy of it.
create index events_follow_ups on events (task)
  where type = 'follow_up.added';
