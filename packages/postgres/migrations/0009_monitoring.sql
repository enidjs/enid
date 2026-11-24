-- Enid migration 0009: per-action telemetry and monitor results (BUILD_PLAN M3-11; SPEC §19.2).
--
-- action_metrics: one row per action per hour, added to by every call (calls, errors, latency in
-- buckets, cost). The application inserts a row and adds to it; a trigger refuses any update that
-- makes a count smaller, so rows only grow. No delete grant (the maintenance role prunes).
--
-- monitor_runs: each API Monitor or SEO scanner run, with its results. Append-only: insert and
-- select, no update or delete grant. Results are what was checked and what to fix; they hold no
-- record or visitor data.

create table action_metrics (
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  action      text not null check (action ~ '^[a-z0-9][a-z0-9.\-]{0,127}$'),
  hour        timestamptz not null check (date_trunc('hour', hour) = hour),
  calls       bigint not null default 0 check (calls >= 0),
  errors      bigint not null default 0 check (errors >= 0 and errors <= calls),
  buckets     bigint[] not null check (array_length(buckets, 1) = 12 and 0 <= all (buckets)),
  total_ms    bigint not null default 0 check (total_ms >= 0),
  cost_usd    numeric(12,6) not null default 0 check (cost_usd >= 0),
  primary key (project_id, action, hour)
);
create index action_metrics_recent on action_metrics (project_id, hour desc);

alter table action_metrics enable row level security;
alter table action_metrics force row level security;
create policy org_isolation on action_metrics using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on action_metrics to enid_app;
grant update (calls, errors, buckets, total_ms, cost_usd) on action_metrics to enid_app;

create or replace function enid.action_metrics_grow() returns trigger
language plpgsql as $$
declare i int;
begin
  if new.calls < old.calls or new.errors < old.errors or new.total_ms < old.total_ms or new.cost_usd < old.cost_usd then
    raise exception 'enid: action metrics only grow';
  end if;
  for i in 1..12 loop
    if new.buckets[i] < old.buckets[i] then
      raise exception 'enid: action metrics only grow';
    end if;
  end loop;
  return new;
end $$;

create trigger action_metrics_grow before update on action_metrics
  for each row execute function enid.action_metrics_grow();

create table monitor_runs (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  source      text not null check (source in ('monitor', 'seo')),
  at          timestamptz not null default now(),
  version_id  uuid,
  passed      int not null check (passed >= 0),
  failed      int not null check (failed >= 0),
  results     jsonb not null check (jsonb_typeof(results) = 'array' and octet_length(results::text) <= 1048576)
);
create index monitor_runs_recent on monitor_runs (project_id, source, at desc);

alter table monitor_runs enable row level security;
alter table monitor_runs force row level security;
create policy org_isolation on monitor_runs using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on monitor_runs to enid_app;
