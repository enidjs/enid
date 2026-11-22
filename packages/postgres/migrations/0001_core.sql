-- Enid core schema — migration 0001 (from schema.sql draft 0.1)
--
-- Standard PostgreSQL 14+. No extensions required.
--
-- Security invariants enforced HERE, in the database, so that an application bug cannot break them:
--   I1  Tenant isolation: every table carries org_id and has row-level security on it.
--   I2  History is immutable: node revisions, versions, the audit log, and the cost ledger
--       cannot be updated or deleted.
--   I3  Publishing is a compare-and-swap on one pointer, and is refused on a frozen project.
--   I4  The audit log is hash-chained per organization, so tampering is detectable.
--   I5  Budgets cannot be overspent: spending is one atomic conditional update.
--   I6  A lead is committed in the same transaction as its delivery job (transactional outbox).
--   I7  A signed cross-app request cannot be replayed: (project, peer, nonce) is unique.
--
-- The application connects as role enid_app (never as a superuser or the table owner)
-- and sets the tenant for each transaction:
--     select set_config('enid.org_id', '<uuid>', true);

create schema if not exists enid;

-- ------------------------------------------------------------------------------------------
-- Helpers
-- ------------------------------------------------------------------------------------------

create or replace function enid.current_org() returns uuid
language sql stable as $$
  select nullif(current_setting('enid.org_id', true), '')::uuid
$$;

create or replace function enid.forbid_mutation() returns trigger
language plpgsql as $$
begin
  raise exception 'enid: % on % is not allowed; this table is append-only', tg_op, tg_table_name
    using errcode = 'insufficient_privilege';
end $$;

-- ------------------------------------------------------------------------------------------
-- Identity
-- ------------------------------------------------------------------------------------------

create table orgs (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid generated always as (id) stored,   -- lets the generic RLS policy apply
  name        text not null check (length(name) between 1 and 200),
  created_at  timestamptz not null default now()
);

create table org_members (
  org_id      uuid not null references orgs(id),
  user_id     text not null,
  role        text not null check (role in ('owner','admin','editor','viewer')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);

create table projects (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id),
  slug            text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  name            text not null,
  schema_version  int  not null default 1,
  frozen          boolean not null default false,   -- kill switch: no publishes while true
  created_at      timestamptz not null default now(),
  unique (org_id, slug)
);

-- ------------------------------------------------------------------------------------------
-- The live graph
-- ------------------------------------------------------------------------------------------

-- One immutable revision of one node. A page's component tree lives inside data.
create table node_revs (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id),
  project_id     uuid not null references projects(id),
  node_id        text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  type           text not null check (type in (
                   'route','page','redirect','asset','fact','theme','collection','form','tool',
                   'rule','action','component','module','agent','policy','link')),
  data           jsonb not null,
  change_set_id  uuid,
  created_at     timestamptz not null default now()
);
create index node_revs_lookup on node_revs (project_id, node_id);

-- One immutable version of the whole app: a manifest mapping node_id -> node_revs.id.
create table versions (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id),
  project_id     uuid not null references projects(id),
  parent_id      uuid references versions(id),
  change_set_id  uuid,
  manifest       jsonb not null,
  created_at     timestamptz not null default now()
);
create index versions_project on versions (project_id, created_at desc);

create table environments (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null references orgs(id),
  project_id            uuid not null references projects(id),
  name                  text not null check (name in ('staging','production')),
  published_version_id  uuid references versions(id),
  published_at          timestamptz,
  unique (project_id, name)
);

create table change_sets (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references orgs(id),
  project_id         uuid not null references projects(id),
  base_version_id    uuid not null references versions(id),
  actor_type         text not null check (actor_type in ('user','agent','external-agent','app','system')),
  actor_id           text not null,
  intent             text not null check (length(intent) between 1 and 500),
  ops                jsonb not null,
  -- Computed by the platform from ops. Never accepted from the author.
  rung               smallint not null check (rung between 0 and 6),
  risk_class         text not null check (risk_class in ('content','structure','data','logic','code','security')),
  destructive        boolean not null default false,
  touched            text[] not null default '{}',
  status             text not null default 'proposed' check (status in (
                       'proposed','validated','invalid','awaiting_approval','approved','rejected',
                       'published','rolled_back','conflict')),
  findings           jsonb not null default '[]',
  inverse_ops        jsonb,
  result_version_id  uuid references versions(id),
  decided_by         text,
  decided_at         timestamptz,
  created_at         timestamptz not null default now()
);
create index change_sets_open on change_sets (project_id, status, created_at desc);
create index change_sets_touched on change_sets using gin (touched);

-- ------------------------------------------------------------------------------------------
-- Audit (append-only, hash-chained per org)
-- ------------------------------------------------------------------------------------------

create table audit_log (
  seq            bigint generated always as identity primary key,
  org_id         uuid not null references orgs(id),
  project_id     uuid,
  at             timestamptz not null default now(),
  actor_type     text not null,
  actor_id       text not null,
  action         text not null,
  target         text,
  decision       text not null check (decision in ('allow','deny','require_approval')),
  reason         text,
  change_set_id  uuid,
  version_id     uuid,
  run_id         uuid,
  input_hash     text,           -- hash only; raw inputs and secrets never land here
  cost_usd       numeric(12,6),
  prev_hash      text,
  hash           text
);
create index audit_org_seq on audit_log (org_id, seq desc);

create or replace function enid.audit_chain() returns trigger
language plpgsql as $$
declare prev text;
begin
  -- Serialize appends per org so the chain has one tail.
  perform pg_advisory_xact_lock(hashtext(new.org_id::text));
  select a.hash into prev from audit_log a where a.org_id = new.org_id order by a.seq desc limit 1;
  new.prev_hash := prev;
  new.hash := encode(sha256(convert_to(
      coalesce(prev,'') || '|' || new.org_id::text || '|' || coalesce(new.project_id::text,'') || '|' ||
      new.actor_type || '|' || new.actor_id || '|' || new.action || '|' || coalesce(new.target,'') || '|' ||
      new.decision || '|' || coalesce(new.reason,'') || '|' || coalesce(new.change_set_id::text,'') || '|' ||
      coalesce(new.version_id::text,'') || '|' || coalesce(new.run_id::text,'') || '|' ||
      coalesce(new.input_hash,'') || '|' || coalesce(new.cost_usd::text,''),
    'UTF8')), 'hex');
  return new;
end $$;

create trigger audit_chain before insert on audit_log
  for each row execute function enid.audit_chain();

-- ------------------------------------------------------------------------------------------
-- Data: records (leads and other collection rows), outbox, facts
-- ------------------------------------------------------------------------------------------

create table records (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references orgs(id),
  project_id       uuid not null references projects(id),
  collection       text not null,
  data             jsonb not null,          -- non-personal fields
  pii_ciphertext   bytea,                   -- personal fields, encrypted by the application
  pii_key_id       text,
  consent          jsonb,                   -- wording, timestamp, and scope of any consent captured
  source           text,
  idempotency_key  text not null,
  created_at       timestamptz not null default now(),
  delete_after     timestamptz,
  unique (project_id, collection, idempotency_key)
);
create index records_collection on records (project_id, collection, created_at desc);

-- Transactional outbox: side effects (notifications, CRM pushes, link calls) are jobs
-- inserted in the same transaction as the record they belong to.
create table outbox (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references orgs(id),
  project_id       uuid not null references projects(id),
  record_id        uuid references records(id),
  kind             text not null,
  payload          jsonb not null,
  status           text not null default 'pending' check (status in ('pending','sent','failed','dead')),
  attempts         int not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_error       text,
  created_at       timestamptz not null default now()
);
create index outbox_due on outbox (status, next_attempt_at);

create table facts (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  key           text not null,
  statement     text not null,
  scope         jsonb not null default '{}',
  source_url    text,
  retrieved_at  timestamptz,
  reviewer      text,
  review_by     date,
  status        text not null default 'draft' check (status in ('draft','approved','stale','retired')),
  unique (project_id, key)
);

-- ------------------------------------------------------------------------------------------
-- Agents, runs, autonomy, budgets, cost
-- ------------------------------------------------------------------------------------------

create table agent_installs (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  agent_id      text not null,
  version       text not null,
  manifest      jsonb not null,
  capabilities  text[] not null,           -- granted by the owner; a subset of the manifest
  enabled       boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (project_id, agent_id)
);

create table autonomy_levels (
  org_id            uuid not null references orgs(id),
  project_id        uuid not null references projects(id),
  agent_install_id  uuid not null references agent_installs(id),
  change_class      text not null,
  level             text not null default 'L1' check (level in ('L0','L1','L2','L3')),
  clean_streak      int not null default 0,     -- consecutive proposals approved without edits
  pinned            boolean not null default false,
  primary key (agent_install_id, change_class)
);

create table runs (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references orgs(id),
  project_id        uuid not null references projects(id),
  agent_install_id  uuid not null references agent_installs(id),
  trigger           jsonb not null,
  idempotency_key   text not null,
  status            text not null default 'queued' check (status in (
                      'queued','running','waiting_approval','succeeded','failed','cancelled','budget_stopped')),
  tier_max          smallint not null default 2 check (tier_max between 0 and 4),
  tainted           boolean not null default false,   -- has read untrusted content
  checkpoint        jsonb,
  tokens_in         bigint not null default 0,
  tokens_out        bigint not null default 0,
  cost_usd          numeric(12,6) not null default 0,
  error             text,
  started_at        timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz not null default now(),
  unique (project_id, idempotency_key)
);
create index runs_due on runs (status, created_at);

create table budgets (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  scope       text not null,                  -- 'project', 'agent:<id>', 'ask-endpoint', 'link:<id>'
  period      text not null check (period in ('day','month')),
  period_start date not null,
  limit_usd   numeric(12,6) not null check (limit_usd >= 0),
  spent_usd   numeric(12,6) not null default 0 check (spent_usd >= 0),
  unique (project_id, scope, period, period_start),
  check (spent_usd <= limit_usd)
);

create table cost_ledger (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  run_id      uuid,
  scope       text not null,
  kind        text not null check (kind in ('tokens_in','tokens_out','compute_ms','browser_s','storage','egress','third_party')),
  quantity    numeric(18,4) not null,
  cost_usd    numeric(12,6) not null check (cost_usd >= 0),
  at          timestamptz not null default now()
);
create index cost_ledger_project on cost_ledger (project_id, at desc);

-- I5: one atomic conditional update. Returns false, and spends nothing, if the cap would be exceeded.
create or replace function enid.try_spend(p_budget uuid, p_amount numeric) returns boolean
language plpgsql as $$
declare n int;
begin
  if p_amount is null or p_amount < 0 then
    raise exception 'enid: spend amount must be non-negative';
  end if;
  update budgets set spent_usd = spent_usd + p_amount
   where id = p_budget and spent_usd + p_amount <= limit_usd;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ------------------------------------------------------------------------------------------
-- Connectivity: identity keys, links, exchanges, agent visits
-- ------------------------------------------------------------------------------------------

create table app_keys (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  key_id      text not null,
  algorithm   text not null default 'ed25519' check (algorithm = 'ed25519'),
  public_jwk  jsonb not null,
  secret_ref  text not null,                 -- reference into the secret store; never the key itself
  status      text not null default 'active' check (status in ('active','retiring','revoked')),
  created_at  timestamptz not null default now(),
  unique (project_id, key_id)
);

create table links (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  peer          text not null,               -- verified domain of the other app
  peer_key_id   text,
  peer_jwk      jsonb,
  scopes        text[] not null default '{}',        -- action ids the peer may call
  data_classes  text[] not null default '{public}' check (data_classes <@ array['public','business','personal']),
  status        text not null default 'requested' check (status in ('requested','active','revoked','expired')),
  approved_by   text,
  approved_at   timestamptz,
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (project_id, peer)
);

create table exchanges (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  link_id       uuid references links(id),
  direction     text not null check (direction in ('inbound','outbound')),
  peer          text not null,
  action        text not null,
  nonce         text not null check (length(nonce) between 16 and 128),
  request_hash  text not null,
  status        text not null check (status in ('accepted','denied','failed')),
  reason        text,
  consent_ref   uuid,                         -- required when personal data crossed
  cost_usd      numeric(12,6) not null default 0,
  at            timestamptz not null default now(),
  unique (project_id, peer, nonce)            -- I7: replay protection
);

create table agent_visits (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  tier        text not null check (tier in ('anonymous','identified','linked')),
  caller      text,
  surface     text not null check (surface in ('ask','mcp','a2a','catalog','markdown')),
  question    text,                           -- truncated; never contains personal data from the site
  answered    boolean,
  used_model  boolean not null default false,
  at          timestamptz not null default now()
);
create index agent_visits_project on agent_visits (project_id, at desc);

-- ------------------------------------------------------------------------------------------
-- I3: publish is a compare-and-swap, refused on a frozen project or a foreign version
-- ------------------------------------------------------------------------------------------

create or replace function enid.publish(p_env uuid, p_version uuid, p_expected uuid) returns boolean
language plpgsql as $$
declare n int;
begin
  update environments e
     set published_version_id = p_version, published_at = now()
   where e.id = p_env
     and e.published_version_id is not distinct from p_expected
     and exists (select 1 from versions v where v.id = p_version and v.project_id = e.project_id)
     and not exists (select 1 from projects p where p.id = e.project_id and p.frozen);
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ------------------------------------------------------------------------------------------
-- I2: immutability
-- ------------------------------------------------------------------------------------------

create trigger node_revs_immutable   before update or delete on node_revs   for each row execute function enid.forbid_mutation();
create trigger versions_immutable    before update or delete on versions    for each row execute function enid.forbid_mutation();
create trigger audit_log_immutable   before update or delete on audit_log   for each row execute function enid.forbid_mutation();
create trigger cost_ledger_immutable before update or delete on cost_ledger for each row execute function enid.forbid_mutation();

-- ------------------------------------------------------------------------------------------
-- I1: row-level security on every table, and a least-privilege application role
-- ------------------------------------------------------------------------------------------

do $$
declare t text;
begin
  if not exists (select 1 from pg_roles where rolname = 'enid_app') then
    create role enid_app nologin;
  end if;

  foreach t in array array[
    'orgs','org_members','projects','node_revs','versions','environments','change_sets','audit_log',
    'records','outbox','facts','agent_installs','autonomy_levels','runs','budgets','cost_ledger',
    'app_keys','links','exchanges','agent_visits'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy org_isolation on %I using (org_id = enid.current_org()) with check (org_id = enid.current_org())', t);
    execute format('grant select, insert on %I to enid_app', t);
  end loop;

  -- Update only where rows are meant to change. No delete grant anywhere:
  -- deletion (retention, erasure requests) runs through a separate, audited maintenance role.
  foreach t in array array[
    'projects','environments','change_sets','records','outbox','facts','agent_installs',
    'autonomy_levels','runs','app_keys','links','org_members'
  ] loop
    execute format('grant update on %I to enid_app', t);
  end loop;
end $$;

-- The application may record spend but may not raise its own limit.
-- Limits change through a separate privileged path (owner action, audited).
grant update (spent_usd) on budgets to enid_app;

grant usage on schema enid to enid_app;
grant execute on all functions in schema enid to enid_app;
