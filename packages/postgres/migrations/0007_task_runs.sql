-- Enid migration 0007: scheduled task runs (BUILD_PLAN M3-8).
--
-- The executor runs each scheduled task (declared in the app's code) at most once per slot: the
-- minute its cron matches. A tick claims a slot by inserting its row; the primary key makes the
-- claim atomic, so of any number of ticks or worker instances that try at once, one wins.
--
-- Only the outcome changes after the claim: the application role may update status,
-- finished_at, and error, and nothing else. No delete grant (the maintenance role prunes old
-- rows). Agents' runs stay in the runs table (0001), which needs an agent install.

create table task_runs (
  org_id       uuid not null references orgs(id),
  project_id   uuid not null references projects(id),
  task         text not null check (task ~ '^[a-z][a-z0-9._-]{0,63}$'),
  slot         timestamptz not null check (date_trunc('minute', slot) = slot),
  status       text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  error        text check (length(error) <= 2000),
  primary key (project_id, task, slot),
  constraint task_runs_finished check ((status = 'running') = (finished_at is null))
);
create index task_runs_recent on task_runs (project_id, started_at desc);

alter table task_runs enable row level security;
alter table task_runs force row level security;
create policy org_isolation on task_runs using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on task_runs to enid_app;
grant update (status, finished_at, error) on task_runs to enid_app;
