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
  primary key (task, digest),
  -- The digest names the text: it is the SHA-256 of the bytes of the salt,
  -- when there is one, followed by the UTF-8 bytes of the text. Why here: the
  -- hash of an event covers the digest in its payload and not the stored
  -- text, so no role can write another text under a digest.
  check (
    digest = encode(
      sha256(
        coalesce(decode(salt, 'hex'), ''::bytea) || convert_to(text, 'UTF8')
      ),
      'hex'
    )
  ),
  check (size = octet_length(convert_to(text, 'UTF8')))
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

-- The role of the control plane writes a content and a reference, and it
-- deletes a content that nothing refers to. It deletes no reference: the
-- functions of the database that take a payload or the output of a task away
-- do that, each with the event that allows it. Why: the hash of an event
-- covers the digest in its payload and not the row of its reference, so a
-- reference that went without such an event would not show. The foreign key
-- then keeps every content that an event still refers to.
grant select, insert, delete on contents to nigel_app;
grant select, insert on event_contents to nigel_app;
