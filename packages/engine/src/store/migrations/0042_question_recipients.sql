-- A null list means anyone. The names are structure, so a removal of the
-- text of the question leaves them in place.
alter table questions add column asked text[];
