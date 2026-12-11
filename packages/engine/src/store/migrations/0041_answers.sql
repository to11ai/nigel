-- An answer and a skip of a question (see People: watching and steering in
-- docs/design/people-and-boards.md#people-watching-and-steering).

-- The answer of a question that a person answered, and the person or the
-- engine that answered, skipped or closed it. A removal of its
-- `question.answered` empties the answer, and the person stays: who
-- closed a question is structure.
alter table questions add column answer text;
alter table questions add column closed_by jsonb;

-- Whether the wait of its run ended after the question closed. A steering
-- message of the kind `answers` holds the questions of its run that are not
-- told yet. Why: a message holds the questions of one wait only, and a run
-- can wait more than once.
alter table questions add column told boolean not null default false;

grant update (state, answer, closed_by, told) on questions to nigel_app;
