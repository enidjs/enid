-- Enid migration 0020: the post-publish watch (BUILD_PLAN M4-6; SPEC §5.4 step 7; design E9;
-- threat T-17). Needs the owner's review.
--
-- One row per watched publish: the change set, the version it published, and the version it
-- replaced, which is the only version an automatic rollback may go to. The baseline (the probes on
-- the previous version, and the action error counts before the publish) is written once, with the
-- row. Each check at 1, 5, and 15 minutes appends its probes to results.
--
-- - Who is watched, and what the watch may do, is fixed at insert: the change set, both versions,
--   the author, auto_rollback, the targets, the start, and the baseline cannot be updated (the
--   column grant leaves them out, and the guard refuses a change to them).
-- - A person's publish is never rolled back automatically: auto_rollback is false for a user.
-- - A closed watch (kept, rolled_back, breached, superseded) stays closed, and checks only count up.
-- - RLS forced, as on every tenant table. No delete grant.
-- - The change set and both versions are tied to the watch's project by composite keys, so a row
--   can never name another project's (or tenant's) change set or versions.

alter table change_sets add constraint change_sets_id_project_key unique (id, project_id);
alter table versions add constraint versions_id_project_key unique (id, project_id);

create table watches (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references orgs(id),
  project_id           uuid not null,
  change_set_id        uuid not null,
  env                  text not null check (env in ('production', 'staging')),
  version_id           uuid not null,
  previous_version_id  uuid not null,
  author_type          text not null check (author_type in ('user', 'agent', 'external-agent', 'app', 'system')),
  author_id            text not null check (length(author_id) between 1 and 200),
  author_run_id        text check (author_run_id is null or length(author_run_id) between 1 and 128),
  auto_rollback        boolean not null,
  targets              text[] not null default '{}' check (cardinality(targets) <= 200),
  started_at           timestamptz not null,
  checks_done          smallint not null default 0 check (checks_done between 0 and 3),
  next_check_at        timestamptz,
  baseline             jsonb not null check (jsonb_typeof(baseline) = 'object' and octet_length(baseline::text) <= 262144),
  results              jsonb not null default '[]' check (jsonb_typeof(results) = 'array' and octet_length(results::text) <= 786432),
  status               text not null default 'watching'
                         check (status in ('watching', 'kept', 'rolled_back', 'breached', 'superseded')),
  breach               jsonb check (breach is null or (jsonb_typeof(breach) = 'object' and octet_length(breach::text) <= 4096)),
  closed_at            timestamptz,
  constraint watches_versions_differ check (version_id <> previous_version_id),
  constraint watches_people_not_rolled_back check (not auto_rollback or author_type <> 'user'),
  constraint watches_open_shape check ((status = 'watching') = (closed_at is null) and (status <> 'watching' or next_check_at is not null)),
  constraint watches_breach_shape check ((status in ('rolled_back', 'breached')) = (breach is not null)),
  constraint watches_rollback_allowed check (status <> 'rolled_back' or auto_rollback),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (change_set_id, project_id) references change_sets (id, project_id),
  foreign key (version_id, project_id) references versions (id, project_id),
  foreign key (previous_version_id, project_id) references versions (id, project_id)
);
create unique index watches_change_set on watches (project_id, change_set_id);
create index watches_due on watches (project_id, next_check_at) where status = 'watching';
create index watches_open_env on watches (project_id, env) where status = 'watching';

alter table watches enable row level security;
alter table watches force row level security;
create policy org_isolation on watches using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on watches to enid_app;
-- The application advances a watch and closes it, and nothing more.
grant update (checks_done, next_check_at, results, status, breach, closed_at) on watches to enid_app;

create function enid.watches_guard() returns trigger language plpgsql as $$
begin
  if old.status <> 'watching' then
    raise exception 'watch % is closed (%); a closed watch does not change', old.id, old.status;
  end if;
  if new.checks_done < old.checks_done then
    raise exception 'watch %: checks only count up', old.id;
  end if;
  if (to_jsonb(new) - array['checks_done', 'next_check_at', 'results', 'status', 'breach', 'closed_at'])
     <> (to_jsonb(old) - array['checks_done', 'next_check_at', 'results', 'status', 'breach', 'closed_at']) then
    raise exception 'watch %: only its checks and its status change', old.id;
  end if;
  return new;
end $$;
create trigger watches_guard before update on watches for each row execute function enid.watches_guard();
create trigger watches_no_delete before delete on watches for each row execute function enid.forbid_mutation();
