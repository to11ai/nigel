create table creation_references (
  project text not null references projects (id),
  creation_ref uuid not null,
  task text not null unique references tasks (id),
  creation_digest text,
  primary key (project, creation_ref)
);

grant select, insert, update (creation_digest) on creation_references to nigel_app;
