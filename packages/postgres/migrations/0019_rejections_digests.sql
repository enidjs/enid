-- Enid migration 0019: rejection kinds and the daily digest (BUILD_PLAN M4-5; design E7, E12).
--
-- 1. A rejected change set says why, and whether it was wrong or only not wanted now. Only
--    "wrong" demotes an agent's change class and breaks its streak (M4-6). Both are set together,
--    once, with the move to 'rejected': the reason is 1 to 500 characters and the kind one of
--    'wrong' or 'not_now'. A change set that is not rejected holds neither.
-- 2. The daily digest, one per project per day (the site's own day), kept as it was: insert and
--    select only, as for weekly_reports. A second builder for the same day inserts nothing (the
--    primary key), so a repeated tick never sends twice. It holds ids, intents, summaries, and
--    links, never a record's contents or a personal field. No update or delete grant.
-- 3. Digest and urgent notices are outbox jobs with no record: outbox.record_id is already
--    nullable (0001), so nothing changes there.

alter table change_sets add column rejection_reason text
  check (rejection_reason is null or length(rejection_reason) between 1 and 500);
alter table change_sets add column rejection_kind text
  check (rejection_kind is null or rejection_kind in ('wrong', 'not_now'));
alter table change_sets add constraint change_sets_rejection_whole
  check ((rejection_reason is null) = (rejection_kind is null) and (rejection_kind is null or status = 'rejected'));

create table digests (
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  day           date not null,
  generated_at  timestamptz not null default now(),
  digest        jsonb not null check (jsonb_typeof(digest) = 'object' and octet_length(digest::text) <= 1048576),
  primary key (project_id, day),
  foreign key (project_id, org_id) references projects (id, org_id)
);

alter table digests enable row level security;
alter table digests force row level security;
create policy org_isolation on digests using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on digests to enid_app;
