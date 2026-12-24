-- Enid migration 0031: sign-in for outside agents (R1-3; threats T-07, T-63, T-64). Security-critical.
-- Additive only: three tables, and one column on agent_connections. The release that comes with this
-- file reads the column in every query of a connection, so run it before that release starts.
--
--   agent_sign_in_people         How many times everything a person let agents do was ended at once
--                                (they signed out everywhere, or recovered their account). It only grows.
--   agent_sign_in_codes          What a person allowed one agent, for it to exchange once, within a
--                                minute, for a connection and its tokens. It changes only by being used,
--                                and only while its person's count is the one it was allowed under.
--   agent_refresh_tokens         One use each: using one issues the next. A used one presented again
--                                means two parties hold it, and the application ends the connection.
--   agent_connections.client_id  The OAuth client that signed in: only it refreshes the connection.
--                                Null for a connection someone made by minting a token.
--
-- Codes and refresh tokens are stored as SHA-256 hashes. Access tokens are operator_tokens rows of
-- the connection (0029), so everything that holds for those holds for these.

set local lock_timeout = '5s';

-- All at once or none, as in 0029: a table held while waiting for the next could deadlock with a site.
do $$ begin
  for attempt in 1..50 loop
    begin
      lock table public.orgs, public.projects in share row exclusive mode nowait;
      lock table public.agent_connections in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      perform pg_sleep(0.1);
    end;
  end loop;
  raise exception 'migration 0031 found its tables in use for 5 seconds; nothing was changed. Run it again when the site is quieter, or end the transaction that holds them (see pg_stat_activity)'
    using errcode = 'lock_not_available';
end $$;

alter table agent_connections
  add column client_id text check (length(client_id) between 1 and 2048 and client_id !~ '[\u0001-\u0020\u007f-\u009f]');

create table agent_sign_in_people (
  org_id      uuid not null references orgs(id),
  project_id  uuid not null,
  actor_id    text not null check (length(actor_id) between 1 and 128),
  ends        integer not null default 0 check (ends >= 0),
  primary key (project_id, org_id, actor_id),
  foreign key (project_id, org_id) references projects (id, org_id)
);

create table agent_sign_in_codes (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id),
  project_id      uuid not null,
  -- The person who allowed it.
  actor_id        text not null check (length(actor_id) between 1 and 128),
  client_id       text not null check (length(client_id) between 1 and 2048 and client_id !~ '[\u0001-\u0020\u007f-\u009f]'),
  name            text not null check (length(name) between 1 and 80 and name !~ '[\u0001-\u001f\u007f-\u009f]'),
  redirect_uri    text not null check (length(redirect_uri) between 1 and 512 and redirect_uri !~ '[\u0001-\u0020\u007f-\u009f]'),
  code_challenge  text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  scopes          text[] not null check (cardinality(scopes) between 1 and 16 and scopes <@ enid.connection_capabilities()),
  -- The deployment, as on operator_tokens: two that share a database do not take each other's.
  audience        text not null check (length(audience) between 1 and 512),
  code_hash       text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  -- agent_sign_in_people.ends, read before the person's session was: a later count refuses the code.
  ends            integer not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  connection_id   uuid,
  constraint agent_sign_in_codes_hash unique (code_hash),
  constraint agent_sign_in_codes_lifetime check (expires_at > created_at and expires_at <= created_at + interval '60 seconds'),
  constraint agent_sign_in_codes_used check ((used_at is null) = (connection_id is null)),
  foreign key (project_id, org_id) references projects (id, org_id),
  constraint agent_sign_in_codes_person foreign key (project_id, org_id, actor_id)
    references agent_sign_in_people (project_id, org_id, actor_id),
  constraint agent_sign_in_codes_connection foreign key (connection_id, project_id, org_id)
    references agent_connections (id, project_id, org_id)
);

create table agent_refresh_tokens (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id),
  project_id      uuid not null,
  connection_id   uuid not null,
  audience        text not null check (length(audience) between 1 and 512),
  token_hash      text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  constraint agent_refresh_tokens_hash unique (token_hash),
  constraint agent_refresh_tokens_lifetime check (expires_at > created_at),
  foreign key (project_id, org_id) references projects (id, org_id),
  constraint agent_refresh_tokens_connection foreign key (connection_id, project_id, org_id)
    references agent_connections (id, project_id, org_id)
);
create index agent_refresh_tokens_by_connection on agent_refresh_tokens (connection_id);

alter table agent_sign_in_people enable row level security;
alter table agent_sign_in_people force row level security;
create policy org_isolation on agent_sign_in_people using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on agent_sign_in_people to enid_app;
grant update (ends) on agent_sign_in_people to enid_app;

alter table agent_sign_in_codes enable row level security;
alter table agent_sign_in_codes force row level security;
create policy org_isolation on agent_sign_in_codes using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on agent_sign_in_codes to enid_app;
grant update (used_at, connection_id) on agent_sign_in_codes to enid_app;

alter table agent_refresh_tokens enable row level security;
alter table agent_refresh_tokens force row level security;
create policy org_isolation on agent_refresh_tokens using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on agent_refresh_tokens to enid_app;
grant update (used_at) on agent_refresh_tokens to enid_app;

-- The count goes up by one, and never back: a code refused once stays refused.
create function enid.agent_sign_in_people_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.ends not in (0, 1) then raise exception 'the count of a person''s ended agents starts at 0 or 1'; end if;
  elsif new.ends <> old.ends + 1 or (to_jsonb(new) - 'ends') <> (to_jsonb(old) - 'ends') then
    raise exception 'the count of a person''s ended agents goes up by one, and nothing else changes';
  end if;
  return new;
end $$;
create trigger agent_sign_in_people_guard before insert or update on agent_sign_in_people
  for each row execute function enid.agent_sign_in_people_guard();
create trigger agent_sign_in_people_no_delete before delete on agent_sign_in_people
  for each row execute function enid.forbid_mutation();

-- Refuses a code whose person's agents were ended after it was allowed. The share lock is what
-- decides a race: ending them waits for this transaction and then ends what it made, or this one
-- waits for the ending and finds the count changed.
create function enid.agent_sign_in_code_current(code agent_sign_in_codes) returns void language plpgsql as $$
begin
  perform 1 from agent_sign_in_people p
   where p.project_id = code.project_id and p.org_id = code.org_id and p.actor_id = code.actor_id and p.ends = code.ends
     for share;
  if not found then raise exception 'the person''s agents were ended after this sign-in code was allowed'; end if;
end $$;

-- A code is stored unused, used once while it lives, and only for the connection it describes.
create function enid.agent_sign_in_codes_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.used_at is not null then raise exception 'a sign-in code is stored unused'; end if;
    return new;
  end if;
  if old.used_at is not null then raise exception 'sign-in code % was already used', old.id; end if;
  if new.used_at is null or (to_jsonb(new) - 'used_at' - 'connection_id') <> (to_jsonb(old) - 'used_at' - 'connection_id') then
    raise exception 'sign-in codes change only by being used';
  end if;
  if old.expires_at <= now() then raise exception 'sign-in code % has expired', old.id; end if;
  perform enid.agent_sign_in_code_current(old);
  if not exists (
    select 1 from agent_connections c
     where c.id = new.connection_id and c.project_id = new.project_id and c.org_id = new.org_id
       and c.actor_id = new.actor_id and c.client_id = new.client_id and c.name = new.name and c.scopes <@ new.scopes
  ) then
    raise exception 'a sign-in code is used for a connection of its own person and client, with no scope the person did not allow';
  end if;
  return new;
end $$;
create trigger agent_sign_in_codes_guard before insert or update on agent_sign_in_codes
  for each row execute function enid.agent_sign_in_codes_guard();
create function enid.agent_sign_in_codes_stored() returns trigger language plpgsql as $$
begin
  perform enid.agent_sign_in_code_current(new);
  return null;
end $$;
-- After, so that row-level security is what refuses another organization's row.
create trigger agent_sign_in_codes_stored after insert on agent_sign_in_codes
  for each row execute function enid.agent_sign_in_codes_stored();
create trigger agent_sign_in_codes_no_delete before delete on agent_sign_in_codes
  for each row execute function enid.forbid_mutation();

-- A refresh token belongs to a live connection someone signed in for, never outlives it, and is used once.
create function enid.agent_refresh_tokens_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if old.used_at is not null then raise exception 'refresh token % was already used', old.id; end if;
    if new.used_at is null or (to_jsonb(new) - 'used_at') <> (to_jsonb(old) - 'used_at') then
      raise exception 'refresh tokens change only by being used';
    end if;
    if old.expires_at <= now() then raise exception 'refresh token % has expired', old.id; end if;
  elsif new.used_at is not null then
    raise exception 'a refresh token is stored unused';
  end if;
  if not exists (
    select 1 from agent_connections c
     where c.id = new.connection_id and c.project_id = new.project_id and c.org_id = new.org_id
       and c.client_id is not null and c.revoked_at is null and c.expires_at > now() and new.expires_at <= c.expires_at
  ) then
    raise exception 'a refresh token belongs to a live connection that signed in, and does not outlive it';
  end if;
  return new;
end $$;
create trigger agent_refresh_tokens_guard before update on agent_refresh_tokens
  for each row execute function enid.agent_refresh_tokens_guard();
-- After, so that row-level security is what refuses another organization's row.
create trigger agent_refresh_tokens_of_connection after insert on agent_refresh_tokens
  for each row execute function enid.agent_refresh_tokens_guard();
create trigger agent_refresh_tokens_no_delete before delete on agent_refresh_tokens
  for each row execute function enid.forbid_mutation();
