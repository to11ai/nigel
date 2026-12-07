-- The runs of a task with the stream chain of their newest attempt, and the
-- rows of the raw transcripts of each attempt. Only `append` writes the end
-- and the count of a chain (see The two kinds of chain in
-- docs/design/tasks-and-process.md#what-the-thread-proves).

create table runs (
  id text primary key,
  task text not null references tasks (id),
  stage text not null,
  -- The number of the newest attempt, null before the first one started.
  attempt integer,
  -- The end and the count of the stream chain of the newest attempt. The
  -- chain is open from its run.started event to the event that ends it.
  stream_hash text,
  stream_events integer not null default 0,
  stream_open boolean not null default false
);

create table transcripts (
  run text not null references runs (id),
  attempt integer not null,
  task text not null references tasks (id),
  state text not null check (state in ('stored', 'unwanted', 'deleted')),
  primary key (run, attempt)
);

grant select, insert on runs, transcripts to nigel_app;
grant update (attempt, stream_hash, stream_events, stream_open) on runs to nigel_app;
