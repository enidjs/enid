-- Enid migration 0029: connected agents (R1-2; threats T-07, T-19, T-63). Security-critical.
-- Additive only: one table, two columns, checks that allow one more value, and an audit entry that
-- names the person an agent acted for. Nothing the previous image uses goes.
--
--   agent_connections            An outside agent that one person lets act for them: who, what it calls
--                                itself, what it may do at most, and until when (at most 90 days).
--                                It changes only by being revoked, once, and is never deleted.
--   operator_tokens.connection_id  A token of a connection. Its bearer is that agent (actor type
--                                "delegate", with the connection's id), never the person. The trigger
--                                holds it to its connection: same person, project, and organization,
--                                a live connection, and no scope the connection lacks.
--   audit_log.acting_for         The person a connected agent acted for, as "user:<id>". The chain
--                                trigger reads it from the connection, so no caller can leave it out
--                                or name someone else; an entry by an unknown connection is refused.
--
-- Hash version 4 also covers acting_for. Entries written before keep their version and still verify.
-- As in 0017, constraints on tables that may be large are added NOT VALID and validated in 0030.
--
-- Deploy this with the audit.ts that knows version 4: an older verifier reports every new entry as an
-- unknown hash version. packages/postgres/src/audit.ts recomputes every version. Change them together.

set local lock_timeout = '5s';

-- Every table changed below is locked here, all at once or none: a site's own transactions take these
-- tables in different orders, so a migration that held one while it waited for the next could end in
-- a deadlock, and PostgreSQL might stop the site's side of it. Each try holds nothing when it fails.
do $$ begin
  for attempt in 1..50 loop
    begin
      lock table public.orgs, public.projects in share row exclusive mode nowait;
      lock table public.watches, public.backend_operations, public.change_sets, public.operator_tokens, public.audit_log
        in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      perform pg_sleep(0.1);
    end;
  end loop;
  raise exception 'migration 0029 found its tables in use for 5 seconds; nothing was changed. Run it again when the site is quieter, or end the transaction that holds them (see pg_stat_activity)'
    using errcode = 'lock_not_available';
end $$;

-- packages/core/src/contracts.ts CONNECTION_CAPABILITIES (checked by constants-match.test.mjs).
create function enid.connection_capabilities() returns text[] language sql immutable as $$
  select array['graph.read','pages.write','data.read','data.write','leads.read','logic.write','components.write','analytics.read']::text[]
$$;

create table agent_connections (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null,
  -- The person, as change_sets and operator_tokens name one: a host may bring its own sign-in.
  actor_id    text not null check (length(actor_id) between 1 and 128),
  -- What the agent calls itself. Nothing verifies it, so it is shown as a claim.
  name        text not null check (length(name) between 1 and 80 and name !~ '[\u0001-\u001f\u007f-\u009f]'),
  scopes      text[] not null check (cardinality(scopes) between 1 and 16 and scopes <@ enid.connection_capabilities()),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  -- 90 days in hours: `interval '90 days'` counts calendar days, an hour more or less across a clock change.
  constraint agent_connections_lifetime check (expires_at > created_at and expires_at <= created_at + interval '2160 hours'),
  constraint agent_connections_revoked_after_created check (revoked_at is null or revoked_at >= created_at),
  constraint agent_connections_project_key unique (id, project_id, org_id),
  foreign key (project_id, org_id) references projects (id, org_id)
);
create index agent_connections_person on agent_connections (project_id, actor_id, created_at desc);

alter table agent_connections enable row level security;
alter table agent_connections force row level security;
create policy org_isolation on agent_connections using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on agent_connections to enid_app;
grant update (revoked_at) on agent_connections to enid_app;

create function enid.agent_connections_guard() returns trigger language plpgsql as $$
begin
  if old.revoked_at is not null then
    raise exception 'agent connection % is already revoked; connect the agent again instead', old.id;
  end if;
  if new.revoked_at is null or (to_jsonb(new) - 'revoked_at') <> (to_jsonb(old) - 'revoked_at') then
    raise exception 'agent connections change only by revocation';
  end if;
  return new;
end $$;
create trigger agent_connections_guard before update on agent_connections for each row execute function enid.agent_connections_guard();
create trigger agent_connections_no_delete before delete on agent_connections for each row execute function enid.forbid_mutation();

alter table operator_tokens
  add column connection_id uuid,
  add constraint operator_tokens_connection foreign key (connection_id, project_id, org_id)
    references agent_connections (id, project_id, org_id) not valid;
create index operator_tokens_by_connection on operator_tokens (connection_id) where connection_id is not null;

create function enid.operator_tokens_of_connection() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from agent_connections c
     where c.id = new.connection_id and c.project_id = new.project_id and c.org_id = new.org_id
       and c.actor_id = new.actor_id and new.scopes <@ c.scopes
       and c.revoked_at is null and c.expires_at > now()
  ) then
    raise exception 'an agent''s token must belong to a live connection of the same person, with no scope the connection lacks';
  end if;
  return new;
end $$;
create trigger operator_tokens_of_connection before insert on operator_tokens
  for each row when (new.connection_id is not null) execute function enid.operator_tokens_of_connection();

-- A connected agent proposes change sets, authors watches, and asks for backend writes.
alter table change_sets
  drop constraint change_sets_actor_type_check,
  add constraint change_sets_actor_type_check
    check (actor_type in ('user', 'agent', 'external-agent', 'app', 'system', 'delegate')) not valid,
  drop constraint change_sets_token_actor,
  add constraint change_sets_token_actor check (actor_token_id is null or actor_type in ('user', 'delegate')) not valid,
  -- Whatever a connected agent proposes is marked: only a person approves or publishes it (0016).
  add constraint change_sets_delegate_tainted check (actor_type <> 'delegate' or tainted) not valid;
alter table watches
  drop constraint watches_author_type_check,
  add constraint watches_author_type_check
    check (author_type in ('user', 'agent', 'external-agent', 'app', 'system', 'delegate')) not valid;
alter table backend_operations
  drop constraint backend_operations_actor_type_check,
  add constraint backend_operations_actor_type_check
    check (actor_type in ('user', 'agent', 'external-agent', 'app', 'system', 'visitor', 'delegate')) not valid;

alter table audit_log
  add column acting_for text,
  add constraint audit_log_acting_for_delegate check ((actor_type = 'delegate') = (acting_for is not null)) not valid,
  add constraint audit_log_acting_for_versioned check (acting_for is null or hash_version >= 4) not valid,
  drop constraint audit_log_hash_version_known,
  add constraint audit_log_hash_version_known check (hash_version in (1, 2, 3, 4)) not valid,
  alter column hash_version set default 4;

create or replace function enid.audit_chain() returns trigger
language plpgsql as $$
declare
  tail_pos  bigint;
  tail_hash text;
begin
  -- Never from the caller: the connection says who its agent acts for.
  new.acting_for := null;
  if new.actor_type = 'delegate' and new.actor_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    select 'user:' || c.actor_id into new.acting_for
      from agent_connections c
     where c.id = new.actor_id::uuid and c.org_id = new.org_id and c.project_id = new.project_id;
  end if;

  -- Serialize appends per organization; the tail is read after the lock, by position.
  perform pg_advisory_xact_lock(hashtext(new.org_id::text));
  select a.chain_pos, a.hash into tail_pos, tail_hash
    from audit_log a
   where a.org_id = new.org_id
   order by a.chain_pos desc
   limit 1;

  new.chain_pos    := coalesce(tail_pos, 0) + 1;
  new.prev_hash    := tail_hash;
  new.hash_version := 4;
  new.at           := now();
  new.hash := encode(sha256(convert_to(
    'enid.audit.v4'
    || '|' || enid.audit_field(new.prev_hash)
    || '|' || enid.audit_field(new.org_id::text)
    || '|' || enid.audit_field(new.chain_pos::text)
    || '|' || enid.audit_field(to_char(new.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
    || '|' || enid.audit_field(new.project_id::text)
    || '|' || enid.audit_field(new.actor_type)
    || '|' || enid.audit_field(new.actor_id)
    || '|' || enid.audit_field(new.action)
    || '|' || enid.audit_field(new.target)
    || '|' || enid.audit_field(new.decision)
    || '|' || enid.audit_field(new.reason)
    || '|' || enid.audit_field(new.change_set_id::text)
    || '|' || enid.audit_field(new.version_id::text)
    || '|' || enid.audit_field(new.run_id::text)
    || '|' || enid.audit_field(new.input_hash)
    || '|' || enid.audit_field(new.cost_usd::text)
    || '|' || enid.audit_field(new.call_key)
    || '|' || enid.audit_field(new.acting_for),
    'UTF8')), 'hex');
  return new;
end $$;
