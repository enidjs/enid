-- Enid migration 0010: weekly reports (BUILD_PLAN M3-12).
--
-- One report per project per week (named by its Monday), built on Monday morning from the
-- week's checks, changes, leads, spend, and action telemetry, and kept as it was: insert and
-- select only, so a past week's report does not change as older data is pruned. A second
-- builder for the same week inserts nothing (the primary key). No update or delete grant.
-- The report holds counts and check messages, never record contents.

create table weekly_reports (
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  week          date not null check (extract(isodow from week) = 1),
  generated_at  timestamptz not null default now(),
  report        jsonb not null check (jsonb_typeof(report) = 'object' and octet_length(report::text) <= 4194304),
  primary key (project_id, week)
);

alter table weekly_reports enable row level security;
alter table weekly_reports force row level security;
create policy org_isolation on weekly_reports using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on weekly_reports to enid_app;
