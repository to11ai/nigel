-- The positions of the thread entries that the current prompt retold
-- without their content. Why separate from run.spec.events: a removal
-- must not count a line about missing text as a read of that text.
alter table runs add column thread_lines bigint[] not null default '{}';
grant update (thread_lines) on runs to nigel_app;

-- A message can tell the agent how a question closed even when neither
-- the question nor the answer has any text left to list in events.
alter table steering add column questions integer[] not null default '{}';
