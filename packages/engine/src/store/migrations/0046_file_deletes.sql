-- The key is the cursor of the removed file. A later removal of the
-- same bytes gets a different key, even while a worker is still running.
alter table background drop constraint background_kind_check;
alter table background add column file_digest text;
alter table background add constraint background_kind_check check (
  (kind in ('unblock', 'expire') and file_digest is null) or
  (kind = 'delete_file' and file_digest is not null and file_digest ~ '^[a-f0-9]{64}$')
);
