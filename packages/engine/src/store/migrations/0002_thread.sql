-- Projects, definition snapshots, tasks and the events of their threads.
-- Every time in a row comes from the change that writes it, so no column has
-- a default that reads a clock. The role of the control plane, nigel_app, may
-- read and insert events and may neither update, delete nor truncate them.

create table projects (
  id text primary key,
  name text not null unique,
  active_version integer
);

create table definitions (
  project text not null references projects (id),
  version integer not null,
  files jsonb not null,
  engine_version text not null,
  schema_version text not null,
  defaults jsonb not null,
  digest text not null,
  applied_at timestamptz not null,
  applied_by jsonb not null,
  primary key (project, version)
);

create table tasks (
  id text primary key,
  project text not null references projects (id),
  number integer not null,
  -- Written once: no function moves a task to another snapshot.
  definition_version integer not null,
  title text not null,
  inputs jsonb not null,
  state text not null check (
    state in ('open', 'blocked', 'waiting', 'needs_decision', 'finished', 'cancelled')
  ),
  -- The position of the next event. Positions grow and need not be gapless.
  next_position bigint not null default 1,
  -- The hash of the newest process event, null before the first one.
  process_hash text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (project, number),
  foreign key (project, definition_version) references definitions (project, version)
);

create table events (
  task text not null references tasks (id),
  position bigint not null,
  cursor text not null,
  class text not null check (class in ('process', 'stream')),
  type text not null,
  v integer not null,
  actor jsonb not null,
  trust text not null check (trust in ('person', 'agent', 'external')),
  run text,
  attempt integer,
  payload jsonb not null,
  salt text,
  payload_hash text not null,
  prev_hash text not null,
  hash_v integer not null,
  hash text not null,
  at timestamptz not null,
  primary key (task, position),
  unique (task, cursor)
);

grant select, insert on projects, definitions, tasks, events to nigel_app;
grant update (name, active_version) on projects to nigel_app;
grant update (title, state, next_position, process_hash, updated_at) on tasks to nigel_app;
