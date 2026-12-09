-- The gates of a task (see What an approval binds in
-- docs/design/tasks-and-process.md). A gate opens when the walk enters it.

-- One opening of a gate: one row for each task, gate and entry. Every row
-- belongs to its task, so a change takes no lock that a change to another
-- task can want.
create table gates (
  task text not null references tasks (id),
  -- The name of the gate, a stage of the process.
  gate text not null,
  -- The number of the entry of the gate.
  entry integer not null check (entry >= 1),
  kind text not null check (kind in ('approval', 'signal')),
  state text not null check (
    state in ('open', 'approved', 'rejected', 'received', 'expired', 'closed')
  ),
  -- The role that may answer.
  role text not null check (role in ('approver', 'owner')),
  -- The subject of an approval, whole, as it was when the gate opened, and
  -- the stage and the field that it comes from. A signal gate has none.
  subject jsonb,
  subject_stage text,
  subject_field text,
  -- The bytes of the canonical form of the subject in UTF-8.
  subject_size integer check (subject_size >= 0),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  -- The time of the change that opened the gate, and that time plus its
  -- timeout. Both come from the service of the time.
  opened_at timestamptz not null,
  deadline timestamptz not null,
  -- The answer: the person, the time, the board, how the subject was
  -- shown, and the note of a decision or the payload of a signal gate.
  answered_by jsonb,
  answered_at timestamptz,
  board text check (board in ('cli', 'api')),
  shown text check (shown in ('client', 'none')),
  note text,
  payload jsonb,
  primary key (task, gate, entry),
  check ((kind = 'approval') = (subject_stage is not null)),
  check ((subject_stage is null) = (subject_size is null))
);

-- The expiry of a gate is an action in the background. Its key names the
-- gate and its entry.
alter table background drop constraint background_kind_check;
alter table background add constraint background_kind_check
  check (kind in ('unblock', 'expire'));

grant select, insert on gates to nigel_app;
grant update (state, subject, answered_by, answered_at, board, shown, note, payload)
  on gates to nigel_app;
