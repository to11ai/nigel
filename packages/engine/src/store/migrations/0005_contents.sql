-- Content that is stored once for its task under its digest, and one row for
-- each reference of an event to a content. A content belongs to one task, so
-- it is read and written under the lock of that task alone, and a change
-- never waits for a change to another task.

create table contents (
  task text not null references tasks (id),
  digest text not null,
  -- The number of the UTF-8 bytes of the text.
  size integer not null check (size >= 0),
  text text not null,
  -- The 16 random bytes of a salted content as 32 hex characters, null for a
  -- content that is not salted.
  salt text check (salt ~ '^[0-9a-f]{32}$'),
  primary key (task, digest)
);

create table event_contents (
  task text not null,
  position bigint not null,
  digest text not null,
  primary key (task, position, digest),
  foreign key (task, position) references events (task, position),
  foreign key (task, digest) references contents (task, digest)
);

create index event_contents_content on event_contents (task, digest);

grant select, insert, delete on contents, event_contents to nigel_app;
