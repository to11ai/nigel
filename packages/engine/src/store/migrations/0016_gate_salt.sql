-- The salt of the digest of a gate (see What an approval binds in
-- docs/design/tasks-and-process.md).

-- The 16 random bytes that the digest of an opening covers, as 32 hex
-- characters. A gate that opened before this column has none, and a removal
-- that empties the subject of a gate empties its salt with it.
alter table gates
  add column salt text check (salt ~ '^[0-9a-f]{32}$');

grant update (salt) on gates to nigel_app;
