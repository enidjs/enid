-- Enid migration 0028: a record of every version an environment has served (SPEC §5.4; threat T-04).
-- Security-critical. Additive only: one new table and one new trigger on environments.
--
-- A rollback may go only to a version that was live. That was read from the change set's status and
-- result, which a preview or an interrupted publish could leave saying something else. It is now
-- read from this table, which holds one row for each time an environment's pointer moved.
--
-- - Only the database writes it: a trigger on environments, whoever moves the pointer (a publish, a
--   rollback, bootstrap, or the image before this one). enid_app may read it and nothing else, so
--   the application cannot make an unpublished version look published.
-- - Append-only, with forced row-level security, as the other history tables.
-- - Versions served before this migration are entered once each, with env null, when something that
--   is written only after a pointer moved names them: an environment, an allowed publish or rollback
--   in the audit log, or a watch. A publish has always been made on the version then live, so every
--   version such a version was made on was live too.
-- - Each row names the change set its version came from, so what a change set went live as is read
--   here too. change_sets.result_version_id is not proof: an image before this one sets it before the
--   version is live, and again for every preview.
-- - No change set is changed. One left "published" by a publish that stopped before its pointer moved
--   has no version here, so it is no rollback target and conflicts with nothing. It is not set back to
--   "approved": an image before this one may be in the middle of that very publish while this runs.
--   Publishing it says there is no record of it being live, and what to do.

-- A migration role that is not a superuser is held to row-level security on its own tables, and would
-- see no rows below. That is lifted further down, only for such a role, which locks each table against
-- everything. So those locks are taken here, before any weaker one: taken later, they would wait for a
-- session that is itself waiting for this one. A table comes before the ones its foreign keys name.
do $$ begin
  if row_security_active('public.environments'::regclass) then
    lock table public.watches, public.environments, public.audit_log, public.versions in access exclusive mode;
  end if;
end $$;

create table published_versions (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references orgs(id),
  project_id  uuid not null,
  env         text check (env in ('production', 'staging')),  -- null: served before this table existed
  version_id  uuid not null,
  change_set_id uuid,  -- versions.change_set_id, which never changes; null for a project's first version
  at          timestamptz not null default now(),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (version_id, project_id) references versions (id, project_id)
);
create index published_versions_version on published_versions (project_id, version_id);
create index published_versions_change_set on published_versions (change_set_id);

alter table published_versions enable row level security;
alter table published_versions force row level security;
create policy org_isolation on published_versions using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select on published_versions to enid_app;

-- SECURITY DEFINER, because enid_app has no insert. It takes nothing from the caller but the row that
-- moved, and row-level security still applies to it: the row must be the current organization's.
create function enid.record_published_version() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.published_version_id is null then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if new.published_version_id is not distinct from old.published_version_id then
      return null;
    end if;
  end if;
  insert into public.published_versions (org_id, project_id, env, version_id, change_set_id)
  values (new.org_id, new.project_id, new.name, new.published_version_id,
          (select v.change_set_id from public.versions v where v.id = new.published_version_id));
  return null;
end $$;
revoke all on function enid.record_published_version() from public;

-- Before the versions already served are read: from here to the commit no pointer can move.
create trigger environments_record_published after insert or update on environments
  for each row execute function enid.record_published_version();

do $$
declare
  t text;
  guarded text[] := '{}';
begin
  -- Lifted for this one statement, and only for a role that is held to it (the locks are taken above).
  foreach t in array array['environments', 'versions', 'audit_log', 'watches', 'published_versions'] loop
    if row_security_active(('public.' || t)::regclass) then
      execute format('alter table public.%I no force row level security', t);
      guarded := guarded || t;
    end if;
  end loop;

  insert into public.published_versions (org_id, project_id, version_id, change_set_id)
  with recursive served(id, project_id) as (
    (
      select published_version_id, project_id from public.environments where published_version_id is not null
      union
      select version_id, project_id from public.audit_log
       where decision = 'allow' and action in ('change.publish', 'version.rollback') and version_id is not null
      union
      select version_id, project_id from public.watches
      union
      select previous_version_id, project_id from public.watches
    )
    union
    select v.parent_id, v.project_id
      from served s join public.versions v on v.id = s.id and v.project_id = s.project_id
     where v.parent_id is not null
  )
  select v.org_id, v.project_id, v.id, v.change_set_id
    from served s join public.versions v on v.id = s.id and v.project_id = s.project_id
   order by v.created_at, v.id;

  foreach t in array guarded loop
    execute format('alter table public.%I force row level security', t);
  end loop;
end $$;

create trigger published_versions_immutable before update or delete on published_versions
  for each row execute function enid.forbid_mutation();
