-- A file-only approval has a subject and a size but no result stage.
-- The attachment cursors are structure, like the reference to a result.
alter table gates
  add column file_cursors text[] not null default '{}',
  drop constraint gates_check,
  drop constraint gates_check1,
  add check ((kind = 'approval') = (subject_stage is not null or cardinality(file_cursors) > 0)),
  add check ((kind = 'approval') = (subject_size is not null));
