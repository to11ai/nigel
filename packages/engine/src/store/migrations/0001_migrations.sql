-- The table of applied migrations: the name of each file that was applied,
-- and the SHA-256 of its text.
create table migrations (
  name text primary key,
  sha256 text not null
);
