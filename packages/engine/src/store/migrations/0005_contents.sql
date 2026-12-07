-- Content that is stored once under its digest, and one row for each
-- reference of an event to a content. A writer that refers to a content
-- writes the content row in the same statement, and the step that deletes a
-- content which nothing refers to locks its row first and looks for
-- references afterwards, so the two can not cross.

create table contents (
  digest text primary key,
  -- The number of the UTF-8 bytes of the text.
  size integer not null check (size >= 0),
  text text not null,
  -- The 16 random bytes of a salted content as 32 hex characters, null for a
  -- content that is not salted.
  salt text check (salt ~ '^[0-9a-f]{32}$')
);

create table event_contents (
  task text not null,
  position bigint not null,
  digest text not null references contents (digest),
  primary key (task, position, digest),
  foreign key (task, position) references events (task, position)
);

create index event_contents_digest on event_contents (digest);

grant select, insert, delete on contents, event_contents to nigel_app;
-- Why: a writer that finds the content takes the lock of its row with an
-- update that changes nothing, and the delete step locks it for update.
grant update (size) on contents to nigel_app;
