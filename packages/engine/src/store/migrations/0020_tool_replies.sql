-- An engine tool call is carried out once by its id (see The engine tools
-- in docs/design/tasks-and-process.md#what-an-agent-can-do).

-- The reply of each tool call that appended an event, under its run and the
-- id that the tool server gives the call and each repeat of it. Why no text
-- of a payload: the reply of a refused result reads its errors from the
-- result.rejected that `rejected` names, so a removal reaches them there.
create table tool_replies (
  run text not null references runs (id),
  id text not null check (id <> ''),
  reply jsonb not null,
  -- The cursor of the result.rejected of a refused result, or null.
  rejected text,
  primary key (run, id)
);

grant select, insert on tool_replies to nigel_app;
