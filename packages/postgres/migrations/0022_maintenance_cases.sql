-- Enid migration 0022: the API Maintenance agent's cases (BUILD_PLAN M4-13; SPEC §19.3, D19).
-- Needs the owner's review.
--
-- One row per regression the agent handled, by its key (a hash of what failed, where, and on which
-- version), so a regression is handled once: what the deterministic monitoring found, the versions
-- it passed and fails on, the diagnosis, the failing regression test (a probe pair for data, a test
-- file for code), the code fix when there is one, and what became of it.
--
-- - Everything the agent found and wrote is fixed at insert. Only a code case changes, and only by
--   a person: code_waiting to approved or declined (with who decided), then approved to pr_opened
--   (with the pull request's address). Every other status is final. The column grant and the
--   guard both hold this.
-- - RLS forced, as on every tenant table. No delete grant, and deletes are refused.
-- - Versions and the change set are tied to the case's project by composite keys (0020), so a case
--   can never name another project's (or tenant's) versions or change set.

create table maintenance_cases (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references orgs(id),
  project_id           uuid not null,
  key                  text not null check (key ~ '^[0-9a-f]{32}$'),
  source               text not null check (source in ('monitor', 'watch')),
  kind                 text not null check (kind in ('form', 'calculator', 'page', 'action', 'contract', 'objective', 'seo')),
  target               text not null check (length(target) between 1 and 200),
  found_by             text not null check (found_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  failing_version_id   uuid not null,
  good_version_id      uuid not null,
  -- The stores refuse a diagnosis over 16 KiB, a test over 256 KiB, and a fix over 512 KiB of
  -- compact JSON (caseProblems); jsonb's text adds spaces, so these bounds are twice that.
  diagnosis            jsonb not null check (jsonb_typeof(diagnosis) = 'object' and octet_length(diagnosis::text) <= 32768),
  test                 jsonb check (test is null or (jsonb_typeof(test) = 'object' and octet_length(test::text) <= 524288)),
  fix                  jsonb check (fix is null or (jsonb_typeof(fix) = 'object' and octet_length(fix::text) <= 1048576)),
  status               text not null
                         check (status in ('proposed', 'needs_person', 'code_waiting', 'approved', 'declined', 'pr_opened',
                                           'not_reproduced', 'skipped')),
  reason               text check (reason is null or reason ~ '^[a-z][a-z0-9_:.-]{0,99}$'),
  change_set_id        uuid,
  pull_request         text check (pull_request is null or (pull_request ~ '^https://' and length(pull_request) <= 500)),
  run_id               text check (run_id is null or run_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  cost_usd             numeric(12, 6) not null default 0 check (cost_usd >= 0 and cost_usd <> 'NaN'),
  decided_by           text check (decided_by is null or length(decided_by) between 1 and 200),
  created_at           timestamptz not null default now(),
  constraint maintenance_cases_proposed_shape check ((status = 'proposed') = (change_set_id is not null)),
  constraint maintenance_cases_pr_shape check ((status = 'pr_opened') = (pull_request is not null)),
  constraint maintenance_cases_decided_shape check ((status in ('approved', 'declined', 'pr_opened')) = (decided_by is not null)),
  constraint maintenance_cases_code_shape check (status not in ('code_waiting', 'approved', 'declined', 'pr_opened') or test is not null),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (change_set_id, project_id) references change_sets (id, project_id),
  foreign key (failing_version_id, project_id) references versions (id, project_id),
  foreign key (good_version_id, project_id) references versions (id, project_id)
);
-- The organization leads the key: a conflict is found before row security and foreign keys
-- apply, so a key of (project_id, key) alone would tell one tenant whether another's project has
-- a case. With org_id (which the policy fixes to the caller's), another tenant never conflicts.
create unique index maintenance_cases_key on maintenance_cases (org_id, project_id, key);
create index maintenance_cases_recent on maintenance_cases (project_id, created_at desc, id desc);

alter table maintenance_cases enable row level security;
alter table maintenance_cases force row level security;
create policy org_isolation on maintenance_cases using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select on maintenance_cases to enid_app;
-- Written without who decided or a pull request: with the shape checks, a case is never written
-- already approved, declined, or opened.
grant insert (org_id, project_id, key, source, kind, target, found_by, failing_version_id, good_version_id,
              diagnosis, test, fix, status, reason, change_set_id, run_id, cost_usd) on maintenance_cases to enid_app;
-- A person's decision on a code case, and the pull request it opened: nothing more.
grant update (status, decided_by, pull_request) on maintenance_cases to enid_app;

create function enid.maintenance_cases_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['status', 'decided_by', 'pull_request'])
     <> (to_jsonb(old) - array['status', 'decided_by', 'pull_request']) then
    raise exception 'maintenance case %: only a person''s decision and its pull request change', old.id;
  end if;
  if not ((old.status = 'code_waiting' and new.status in ('approved', 'declined'))
          or (old.status = 'approved' and new.status = 'pr_opened')) then
    raise exception 'maintenance case %: % cannot become %; only code_waiting to approved or declined, then approved to pr_opened',
      old.id, old.status, new.status;
  end if;
  if old.decided_by is not null and new.decided_by is distinct from old.decided_by then
    raise exception 'maintenance case %: who decided is set once', old.id;
  end if;
  return new;
end $$;
create trigger maintenance_cases_guard before update on maintenance_cases for each row execute function enid.maintenance_cases_guard();
create trigger maintenance_cases_no_delete before delete on maintenance_cases for each row execute function enid.forbid_mutation();
