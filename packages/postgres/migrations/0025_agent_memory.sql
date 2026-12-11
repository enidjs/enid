-- Enid migration 0025: agent memory, the hour budget period, and the memory.write capability
-- (M4-15; SPEC §10 and §19.5; SECURITY-MODEL R-TAINT and R-BUDGET). Security-critical.
-- Additive only: a new table, and three check constraints and two trigger functions redefined in
-- this migration (a drop and a create of the same name). Nothing the previous image uses goes.
--
-- 1. agent_memory: what an agent install remembers (packages/core/src/memory.ts). One row per
--    entry, per project and install (agent_node), of kind fact, preference, or episode, with typed
--    data (checked strictly in code at 4 KiB of JSON; the bound here is 8 KiB of jsonb text, which
--    writes the same value with spaces, so it only backs up the code's), a note of at most 500 characters, and a taint mark.
--    Entries are valid from valid_from until valid_to (null while live): a newer fact closes the
--    one it replaces, after Graphiti. Memory is mutable, so it is not one of the append-only
--    tables, but the database keeps what decides:
--    - row-level security, forced, as on every tenant table;
--    - at most 500 live entries per install, 50 of them tainted facts or preferences (agent_memory_cap);
--    - the taint mark is one-way, a closed entry stays closed, and who wrote it, for which run,
--      and when it became true never change (agent_memory_update);
--    - the application role has no delete. An owner forgets an entry: its data and note are wiped
--      and it is closed (forgotten_at), and only a wiped entry may change once closed.
--    Search is PostgreSQL full text over the note and the data ('simple' configuration, no stemming,
--    no embeddings).
--
-- 2. The 'hour' budget period (UTC): the circuit breaker for a run that loops. An owner sets an
--    hour limit in budget_limits like any other. Its open period is a budgets row whose period is
--    'hour:HH' and whose period_start is the day, so the existing unique key (one row per scope,
--    period, and day) holds one row per hour, and an image that predates this migration, which
--    reads only 'day' and 'month' rows, never sees them. enid.budget_open and
--    enid.budget_limit_changed learn the hour; for day and month they do what they did.
--
-- 3. operator_tokens.scopes lists every capability, in contracts.ts order (constants-match.test.mjs),
--    so it gains memory.write. No role grants it (ROLE_CAPABILITIES), so no token carries it.

-- ------------------------------------------------------------------------------------------
-- 1. agent_memory
-- ------------------------------------------------------------------------------------------

create table agent_memory (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  agent_node    text not null check (agent_node ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  kind          text not null check (kind in ('fact', 'preference', 'episode')),
  data          jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 8192),
  note          text check (char_length(note) <= 500),
  tainted       boolean not null default false,
  source        text not null check (source in ('agent', 'framework', 'owner')),
  run_id        uuid,
  valid_from    timestamptz not null default now(),
  valid_to      timestamptz,
  forgotten_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  search        tsvector generated always as (to_tsvector('simple', coalesce(note, '') || ' ' || data::text)) stored,
  foreign key (project_id, org_id) references projects (id, org_id),
  check (valid_to is null or valid_to >= valid_from),
  check (forgotten_at is null or (valid_to is not null and note is null and data = '{}'::jsonb))
);
create index agent_memory_live on agent_memory (project_id, agent_node, kind, valid_from desc) where valid_to is null;
create index agent_memory_search on agent_memory using gin (search);

alter table agent_memory enable row level security;
alter table agent_memory force row level security;
create policy org_isolation on agent_memory using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on agent_memory to enid_app;
grant update (data, note, tainted, valid_to, forgotten_at, updated_at) on agent_memory to enid_app;

-- At most 500 live entries per install, and at most 50 tainted facts and preferences, so a tainted
-- run cannot fill memory for clean writes. Counted under the caller's row-level security, which
-- shows exactly the project's rows.
create or replace function enid.agent_memory_cap() returns trigger
language plpgsql as $$
declare
  live int;
  tainted_live int;
begin
  if new.valid_to is not null then
    return new;
  end if;
  select count(*), count(*) filter (where m.tainted and m.kind <> 'episode') into live, tainted_live from public.agent_memory m
   where m.project_id = new.project_id and m.agent_node = new.agent_node and m.valid_to is null;
  if live >= 500 then
    raise exception 'enid: agent % already holds 500 live memory entries; forget some first', new.agent_node;
  end if;
  if new.tainted and new.kind <> 'episode' and tainted_live >= 50 then
    raise exception 'enid: agent % already holds 50 live tainted memory entries; forget some first', new.agent_node;
  end if;
  return new;
end $$;

create trigger agent_memory_cap before insert on agent_memory
  for each row execute function enid.agent_memory_cap();

-- What an entry may change: its data and note while live (or to be wiped), its taint only to
-- true, and its end once.
create or replace function enid.agent_memory_update() returns trigger
language plpgsql as $$
begin
  if new.id <> old.id or new.org_id <> old.org_id or new.project_id <> old.project_id or new.agent_node <> old.agent_node
     or new.kind <> old.kind or new.source <> old.source or new.run_id is distinct from old.run_id
     or new.valid_from <> old.valid_from or new.created_at <> old.created_at then
    raise exception 'enid: a memory entry keeps its install, kind, source, run, and start';
  end if;
  if old.tainted and not new.tainted then
    raise exception 'enid: a tainted memory entry stays tainted';
  end if;
  if old.forgotten_at is not null then
    raise exception 'enid: memory entry % was forgotten; it does not change', old.id;
  end if;
  if old.valid_to is not null and (new.valid_to is distinct from old.valid_to
     or ((new.data <> old.data or new.note is distinct from old.note) and new.forgotten_at is null)) then
    raise exception 'enid: memory entry % is closed; it can only be forgotten', old.id;
  end if;
  return new;
end $$;

create trigger agent_memory_update before update on agent_memory
  for each row execute function enid.agent_memory_update();

-- ------------------------------------------------------------------------------------------
-- 2. The hour budget period
-- ------------------------------------------------------------------------------------------

alter table budget_limits drop constraint budget_limits_period_check;
alter table budget_limits add constraint budget_limits_period_check check (period in ('hour', 'day', 'month', 'run'));
alter table budgets drop constraint budgets_period_check;
alter table budgets add constraint budgets_period_check
  check (period in ('day', 'month') or period ~ '^hour:([01][0-9]|2[0-3])$');

-- As in 0008, plus the hour: the application opens only the current hour, with the owner's limit.
create or replace function enid.budget_open() returns trigger
language plpgsql as $$
declare
  lim numeric;
  utc timestamp := now() at time zone 'UTC';
  limit_period text := case when new.period like 'hour:%' then 'hour' else new.period end;
  current_start date := case when new.period = 'month' then date_trunc('month', now() at time zone 'UTC')::date
                             else (now() at time zone 'UTC')::date
                        end;
begin
  if current_user <> 'enid_app' then
    return new; -- the privileged roles (migrations, maintenance) are not limited here
  end if;
  if new.org_id is distinct from enid.current_org() then
    return new; -- another tenant's row: row-level security refuses it
  end if;
  if new.period_start <> current_start or (limit_period = 'hour' and new.period <> 'hour:' || to_char(utc, 'HH24')) then
    raise exception 'enid: only the current % of a budget can be opened', limit_period;
  end if;
  select l.limit_usd into lim from budget_limits l
   where l.project_id = new.project_id and l.scope = new.scope and l.period = limit_period;
  if lim is null then
    raise exception 'enid: % has no % limit; an owner sets one first', new.scope, limit_period;
  end if;
  new.limit_usd := lim;
  new.spent_usd := 0;
  return new;
end $$;

-- As in 0008, plus the hour: a new hour limit applies to this hour's open period at once.
create or replace function enid.budget_limit_changed() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.project_id <> old.project_id
                           or new.scope <> old.scope or new.period <> old.period) then
    raise exception 'enid: a budget limit keeps its project, scope, and period';
  end if;
  update public.budgets b
     set limit_usd = greatest(new.limit_usd, b.spent_usd)
   where b.org_id = new.org_id and b.project_id = new.project_id and b.scope = new.scope
     and b.period = case new.period
                      when 'hour' then 'hour:' || to_char(now() at time zone 'UTC', 'HH24')
                      else new.period
                    end
     and b.period_start = case new.period
                            when 'month' then date_trunc('month', now() at time zone 'UTC')::date
                            else (now() at time zone 'UTC')::date
                          end;
  insert into public.audit_log (org_id, project_id, actor_type, actor_id, action, target, decision, reason)
  values (new.org_id, new.project_id, 'user', substr(new.set_by, 6), 'budget.set',
          new.scope || ' ' || new.period || ' ' || new.limit_usd::text, 'allow', 'limit_set');
  return new;
end $$;

revoke all on function enid.budget_limit_changed() from public;

-- ------------------------------------------------------------------------------------------
-- 3. memory.write in the operator token scopes
-- ------------------------------------------------------------------------------------------

alter table operator_tokens drop constraint operator_tokens_scopes_check;
alter table operator_tokens add constraint operator_tokens_scopes_check check (
  cardinality(scopes) between 1 and 16
  and scopes <@ array['graph.read','pages.write','data.read','data.write','records.create','records.own.read','records.own.write',
                      'leads.read','logic.write','components.write','modules.write','publish','rollback','analytics.read',
                      'net.fetch','secrets.use','links.manage','agents.manage','policy.manage','memory.write']::text[]);
