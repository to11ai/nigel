-- The memories of a task, which remember reads under the lock of the task
-- with every removal of the task: a removed memory names the memory that it
-- replaced only in the structure that its removal kept. Why indexes of their
-- own: without them the read walks every event of the task, and a task can
-- hold many thousands of stream events. Why the task alone and not the key:
-- an index over the key would hold a second copy of it, which a removal does
-- not empty.
create index events_memories on events (task)
  where type = 'memory.recorded';

create index events_removals on events (task)
  where type = 'payload.removed';
