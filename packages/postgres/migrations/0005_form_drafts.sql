-- Enid migration 0005: form drafts (BUILD_PLAN M3-3; threat T-15).
--
-- A visitor's form in progress (save and resume) is kept on the server for a few days; the
-- browser holds only its random id, in a cookie. The answers can hold personal data, so the
-- application seals them (AES-256-GCM, bound to the project and draft id) before they get here:
-- this table stores only the ciphertext and the id of the key that sealed it. state holds the
-- rest (step, history, error messages, notice, version, idempotency key), never an answer.
--
-- Like every table: org_id, row-level security, and no delete grant. A finished or reset draft
-- is closed instead: its ciphertext and state are cleared and closed_at is set, and it is never
-- read again. Expired and closed rows are removed by the maintenance role's retention sweep.

create table form_drafts (
  org_id         uuid not null references orgs(id),
  project_id     uuid not null references projects(id),
  id             text not null check (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  form_id        text not null check (length(form_id) between 1 and 256),
  state          jsonb not null check (jsonb_typeof(state) = 'object' and octet_length(state::text) <= 65536),
  sealed         bytea check (octet_length(sealed) <= 262144),
  sealed_key_id  text check (sealed_key_id ~ '^k_[0-9a-f]{16}$'),
  created_at     timestamptz not null,
  expires_at     timestamptz not null,
  updated_at     timestamptz not null default now(),
  closed_at      timestamptz,
  primary key (project_id, id),
  constraint form_drafts_sealed_with_key check ((sealed is null) = (sealed_key_id is null)),
  -- Each save moves expires_at on, but never more than 90 days past the save.
  constraint form_drafts_lifetime check (expires_at > created_at and expires_at <= updated_at + interval '90 days'),
  constraint form_drafts_closed_is_empty check (closed_at is null or (sealed is null and state = '{}'::jsonb))
);
create index form_drafts_expiry on form_drafts (expires_at);

alter table form_drafts enable row level security;
alter table form_drafts force row level security;
create policy org_isolation on form_drafts using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert, update on form_drafts to enid_app;
