-- Enid migration 0022: Enid Auth, built-in sign-in (Enid Identity Phase 1; design
-- docs/proposals/2026-12-01-enid-identity.md §1; plan 2026-12-01-enid-identity-phase-1-plan.md,
-- Part 2). Security-critical. Needs the owner's review before it merges.
--
-- Six tables, one project's people and how they sign in:
--   auth_accounts        staff (one of the four roles) and the app's own visitors
--   auth_passkeys        WebAuthn credentials: the public key and counter, never a secret
--   auth_sessions        signed-in browsers, by the SHA-256 of their cookie's token
--   auth_email_tokens    sign-in, sign-up, recovery, and enrollment links, by the SHA-256 of their token
--   auth_recovery_codes  one-time codes, by their SHA-256
--   auth_challenges      WebAuthn ceremonies in progress, each used once
--
-- Every table follows the rules of 0001 and 0003:
--   - org_id with forced row-level security, and project_id keyed with it (0013), so no row names
--     another organization's project; a child row is keyed with its account's project too;
--   - no secret in plain form: tokens and codes are stored as their hash, shown once when made;
--   - enid_app may select and insert, and update only the columns that change; no delete grant (I1);
--   - each ending (revoked, consumed, used, disabled) is set once, and a row that has ended never
--     changes again (enid.auth_row_guard); a passkey's counter and a session's last-seen time
--     never go back;
--   - lifetimes are capped here as well as in @enidjs/identity: a session 30 days, an email
--     token 72 hours, a challenge 5 minutes.
--
-- Retention without a delete grant, as 0014 does for agent_visits: an insert into sessions, email
-- tokens, or challenges removes at most 100 of the same project's rows of that table that ended
-- long ago (challenges after a day, email tokens after 30 days, sessions after 90). The function
-- runs with its owner's rights, is executable by nobody, pins its search_path, and touches only
-- the new row's organization and project. Those three tables therefore have no delete trigger;
-- accounts, passkeys, and recovery codes do (as operator_tokens in 0003), and are never pruned.

-- ------------------------------------------------------------------------------------------
-- Shared helpers
-- ------------------------------------------------------------------------------------------

-- tg_argv[0]: the columns that end a row (each set once, then the row is final).
-- tg_argv[1]: the other columns that may change while the row is live ('' for none).
create function enid.auth_row_guard() returns trigger language plpgsql as $$
declare
  ends   text[] := string_to_array(tg_argv[0], ',');
  others text[] := string_to_array(coalesce(tg_argv[1], ''), ',');
  o      jsonb := to_jsonb(old);
  n      jsonb := to_jsonb(new);
  c      text;
begin
  foreach c in array ends loop
    if o ->> c is not null then
      raise exception 'enid: % row % has ended (% is set) and does not change again', tg_table_name, old.id, c
        using errcode = 'insufficient_privilege';
    end if;
    -- An ending is stamped with the database's clock, within a minute of the transaction's.
    if n ->> c is not null and ((n ->> c)::timestamptz > now() + interval '1 minute' or (n ->> c)::timestamptz < now() - interval '1 minute') then
      raise exception 'enid: % is set to the time it happens (now()), not %', c, n ->> c
        using errcode = 'check_violation';
    end if;
  end loop;
  if (n - ends - others) <> (o - ends - others) then
    raise exception 'enid: on %, only % may change', tg_table_name, array_to_string(ends || others, ', ')
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- An address as @enidjs/identity's normalizeEmail stores it: printable ASCII without spaces in a
-- local part of 1 to 64 characters with no leading, trailing, or doubled dot; one @; a lowercase
-- domain of two or more labels, none starting or ending with a hyphen; 3 to 254 characters.
create function enid.auth_email_ok(e text) returns boolean language sql immutable as $$
  select length(e) between 3 and 254
     and e ~ '^[!-?A-~]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
     and split_part(e, '@', 1) !~ '(^[.]|[.]$|[.][.])'
$$;

-- ------------------------------------------------------------------------------------------
-- Accounts
-- ------------------------------------------------------------------------------------------

create table auth_accounts (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  kind          text not null check (kind in ('staff', 'visitor')),
  -- The roles of @enidjs/core's Role. Staff have one; visitors none.
  role          text check (role in ('owner', 'admin', 'editor', 'viewer')),
  email         text check (email is null or enid.auth_email_ok(email)),
  display_name  text not null default '' check (length(display_name) <= 80 and display_name !~ '[[:cntrl:]]'),
  created_at    timestamptz not null default now(),
  disabled_at   timestamptz,
  constraint auth_accounts_role_by_kind check ((kind = 'staff') = (role is not null)),
  constraint auth_accounts_disabled_after_created check (disabled_at is null or disabled_at >= created_at),
  constraint auth_accounts_project_key unique (id, project_id),
  constraint auth_accounts_kind_key unique (id, project_id, kind),
  foreign key (project_id, org_id) references projects (id, org_id)
);
-- One account per address in a project, whatever its case.
create unique index auth_accounts_email on auth_accounts (project_id, lower(email)) where email is not null;
create index auth_accounts_role on auth_accounts (project_id, role) where role is not null and disabled_at is null;

-- ------------------------------------------------------------------------------------------
-- Passkeys
-- ------------------------------------------------------------------------------------------

create table auth_passkeys (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references orgs(id),
  project_id       uuid not null,
  account_id       uuid not null,
  -- base64url, at most 1023 bytes decoded (WebAuthn's limit). (PostgreSQL's regex counts stop at 255.)
  credential_id    text not null check (credential_id ~ '^[A-Za-z0-9_-]+$' and length(credential_id) <= 1364),
  -- The COSE key, base64url (an RSA-4096 key is about 540 bytes).
  public_key       text not null check (public_key ~ '^[A-Za-z0-9_-]+$' and length(public_key) between 16 and 2048),
  algorithm        int not null check (algorithm in (-7, -8, -257)),
  sign_count       bigint not null default 0 check (sign_count between 0 and 4294967295),
  transports       text[] not null default '{}' check (
                     cardinality(transports) <= 6
                     and transports <@ array['usb', 'nfc', 'ble', 'smart-card', 'hybrid', 'internal']::text[]),
  backup_eligible  boolean not null,
  backed_up        boolean not null,
  label            text not null default '' check (length(label) <= 80 and label !~ '[[:cntrl:]]'),
  created_at       timestamptz not null default now(),
  last_used_at     timestamptz,
  revoked_at       timestamptz,
  constraint auth_passkeys_backup check (backup_eligible or not backed_up),
  constraint auth_passkeys_times check (
    (last_used_at is null or last_used_at >= created_at) and (revoked_at is null or revoked_at >= created_at)),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (account_id, project_id) references auth_accounts (id, project_id)
);
-- A credential belongs to one account in a project, revoked or not.
create unique index auth_passkeys_credential on auth_passkeys (project_id, credential_id);
create index auth_passkeys_account on auth_passkeys (account_id, created_at desc);

create function enid.auth_passkeys_counter() returns trigger language plpgsql as $$
begin
  if new.sign_count < old.sign_count then
    raise exception 'enid: a passkey''s signature counter never goes back (% to %)', old.sign_count, new.sign_count
      using errcode = 'insufficient_privilege';
  end if;
  if new.last_used_at is distinct from old.last_used_at
     and (new.last_used_at is null or new.last_used_at < coalesce(old.last_used_at, old.created_at) or new.last_used_at > now() + interval '1 minute') then
    raise exception 'enid: a passkey''s last use moves forward to the time it happens'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------------------------------
-- Sessions
-- ------------------------------------------------------------------------------------------

create table auth_sessions (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references orgs(id),
  project_id        uuid not null,
  account_id        uuid not null,
  -- The account's kind, keyed with the account, so a session can never claim another kind.
  kind              text not null check (kind in ('staff', 'visitor')),
  method            text not null check (method in ('passkey', 'email', 'email_recovery', 'recovery_code')),
  token_hash        text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at        timestamptz not null default now(),
  authenticated_at  timestamptz not null default now(),
  last_seen_at      timestamptz not null default now(),
  expires_at        timestamptz not null,
  revoked_at        timestamptz,
  user_agent        text not null default '' check (length(user_agent) <= 120 and user_agent ~ '^[ -~]*$'),
  constraint auth_sessions_lifetime check (expires_at > created_at and expires_at <= created_at + interval '30 days'),
  constraint auth_sessions_times check (
    authenticated_at <= created_at and last_seen_at >= created_at and (revoked_at is null or revoked_at >= created_at)),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (account_id, project_id, kind) references auth_accounts (id, project_id, kind)
);
create index auth_sessions_account on auth_sessions (account_id, created_at desc);
create index auth_sessions_ended on auth_sessions (project_id, expires_at);

create function enid.auth_sessions_seen() returns trigger language plpgsql as $$
begin
  if new.last_seen_at < old.last_seen_at or new.last_seen_at > now() + interval '1 minute' then
    raise exception 'enid: a session''s last-seen time moves forward to the time it happens'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------------------------------
-- Email tokens
-- ------------------------------------------------------------------------------------------

create table auth_email_tokens (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs(id),
  project_id   uuid not null,
  purpose      text not null check (purpose in ('sign_in', 'sign_up', 'recovery', 'enroll')),
  email        text check (email is null or enid.auth_email_ok(email)),
  account_id   uuid,
  role         text check (role in ('owner', 'admin', 'editor', 'viewer')),
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default now(),
  not_before   timestamptz not null,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  revoked_at   timestamptz,
  -- What each purpose names: an existing account, a new visitor's address, or a new staff role.
  constraint auth_email_tokens_shape check (
    (purpose in ('sign_in', 'recovery') and account_id is not null and email is not null and role is null)
    or (purpose = 'sign_up' and account_id is null and email is not null and role is null)
    or (purpose = 'enroll' and account_id is null and role is not null)),
  constraint auth_email_tokens_lifetime check (
    not_before >= created_at and expires_at > not_before and expires_at <= created_at + interval '72 hours'),
  constraint auth_email_tokens_once check (consumed_at is null or revoked_at is null),
  constraint auth_email_tokens_ended check (
    (consumed_at is null or consumed_at >= created_at) and (revoked_at is null or revoked_at >= created_at)),
  constraint auth_email_tokens_project_key unique (id, project_id),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (account_id, project_id) references auth_accounts (id, project_id)
);
create index auth_email_tokens_account on auth_email_tokens (account_id, purpose) where account_id is not null;
create index auth_email_tokens_ended on auth_email_tokens (project_id, expires_at);

-- ------------------------------------------------------------------------------------------
-- Recovery codes
-- ------------------------------------------------------------------------------------------

create table auth_recovery_codes (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null,
  account_id  uuid not null,
  batch       uuid not null,
  code_hash   text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz not null default now(),
  used_at     timestamptz,
  revoked_at  timestamptz,
  constraint auth_recovery_codes_once check (used_at is null or revoked_at is null),
  constraint auth_recovery_codes_ended check (
    (used_at is null or used_at >= created_at) and (revoked_at is null or revoked_at >= created_at)),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (account_id, project_id) references auth_accounts (id, project_id)
);
create index auth_recovery_codes_account on auth_recovery_codes (account_id) where used_at is null and revoked_at is null;

-- ------------------------------------------------------------------------------------------
-- Challenges
-- ------------------------------------------------------------------------------------------

create table auth_challenges (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id),
  project_id      uuid not null,
  purpose         text not null check (purpose in ('register', 'sign_in', 'enroll')),
  account_id      uuid,
  email_token_id  uuid,
  -- 32 random bytes, base64url.
  challenge       text not null unique check (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  consumed_at     timestamptz,
  constraint auth_challenges_shape check (
    (purpose = 'register' and account_id is not null and email_token_id is null)
    or (purpose = 'sign_in' and account_id is null and email_token_id is null)
    or (purpose = 'enroll' and account_id is null and email_token_id is not null)),
  constraint auth_challenges_lifetime check (expires_at > created_at and expires_at <= created_at + interval '5 minutes'),
  constraint auth_challenges_ended check (consumed_at is null or consumed_at >= created_at),
  foreign key (project_id, org_id) references projects (id, org_id),
  foreign key (account_id, project_id) references auth_accounts (id, project_id),
  foreign key (email_token_id, project_id) references auth_email_tokens (id, project_id)
);
create index auth_challenges_ended on auth_challenges (project_id, expires_at);
-- For the foreign keys' checks when the pruner removes an old token or account rows are read.
create index auth_challenges_email_token on auth_challenges (email_token_id) where email_token_id is not null;
create index auth_challenges_account on auth_challenges (account_id) where account_id is not null;

-- ------------------------------------------------------------------------------------------
-- Row-level security, grants, and guards
-- ------------------------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['auth_accounts', 'auth_passkeys', 'auth_sessions', 'auth_email_tokens', 'auth_recovery_codes', 'auth_challenges'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy org_isolation on %I using (org_id = enid.current_org()) with check (org_id = enid.current_org())', t);
    execute format('grant select, insert on %I to enid_app', t);
  end loop;
  -- The tables that are never pruned refuse every removal, as operator_tokens does (0003).
  foreach t in array array['auth_accounts', 'auth_passkeys', 'auth_recovery_codes'] loop
    execute format('create trigger %I before delete on %I for each row execute function enid.forbid_mutation()', t || '_no_delete', t);
  end loop;
end $$;

grant update (email, display_name, disabled_at) on auth_accounts to enid_app;
grant update (sign_count, backed_up, last_used_at, label, revoked_at) on auth_passkeys to enid_app;
grant update (last_seen_at, revoked_at) on auth_sessions to enid_app;
grant update (consumed_at, revoked_at) on auth_email_tokens to enid_app;
grant update (used_at, revoked_at) on auth_recovery_codes to enid_app;
grant update (consumed_at) on auth_challenges to enid_app;

create trigger auth_accounts_guard before update on auth_accounts
  for each row execute function enid.auth_row_guard('disabled_at', 'email,display_name');
create trigger auth_passkeys_guard before update on auth_passkeys
  for each row execute function enid.auth_row_guard('revoked_at', 'sign_count,backed_up,last_used_at,label');
create trigger auth_passkeys_counter before update on auth_passkeys
  for each row execute function enid.auth_passkeys_counter();
create trigger auth_sessions_guard before update on auth_sessions
  for each row execute function enid.auth_row_guard('revoked_at', 'last_seen_at');
create trigger auth_sessions_seen before update on auth_sessions
  for each row execute function enid.auth_sessions_seen();
create trigger auth_email_tokens_guard before update on auth_email_tokens
  for each row execute function enid.auth_row_guard('consumed_at,revoked_at', '');
create trigger auth_recovery_codes_guard before update on auth_recovery_codes
  for each row execute function enid.auth_row_guard('used_at,revoked_at', '');
create trigger auth_challenges_guard before update on auth_challenges
  for each row execute function enid.auth_row_guard('consumed_at', '');

-- ------------------------------------------------------------------------------------------
-- Retention (as 0014)
-- ------------------------------------------------------------------------------------------

create function enid.auth_prune() returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_table_name = 'auth_challenges' then
    delete from public.auth_challenges
     where id in (select c.id from public.auth_challenges c
                   where c.org_id = new.org_id and c.project_id = new.project_id
                     and c.expires_at < pg_catalog.now() - interval '1 day'
                   order by c.expires_at, c.id limit 100 for update skip locked);
  elsif tg_table_name = 'auth_email_tokens' then
    -- Old challenges naming old tokens go first (a challenge lives five minutes; these ended long ago).
    delete from public.auth_challenges
     where id in (select c.id from public.auth_challenges c
                   where c.org_id = new.org_id and c.project_id = new.project_id
                     and c.expires_at < pg_catalog.now() - interval '1 day'
                     and c.email_token_id is not null
                   order by c.expires_at, c.id limit 100 for update skip locked);
    -- Then old tokens that nothing names any more: a token a challenge still names (one that is
    -- live, or locked by a ceremony in progress) waits for a later prune.
    delete from public.auth_email_tokens
     where id in (select t.id from public.auth_email_tokens t
                   where t.org_id = new.org_id and t.project_id = new.project_id
                     and t.expires_at < pg_catalog.now() - interval '30 days'
                     and not exists (select 1 from public.auth_challenges c where c.email_token_id = t.id)
                   order by t.expires_at, t.id limit 100 for update skip locked);
  elsif tg_table_name = 'auth_sessions' then
    delete from public.auth_sessions
     where id in (select s.id from public.auth_sessions s
                   where s.org_id = new.org_id and s.project_id = new.project_id
                     and s.expires_at < pg_catalog.now() - interval '90 days'
                   order by s.expires_at, s.id limit 100 for update skip locked);
  end if;
  return null;
end
$$;

revoke all on function enid.auth_prune() from public;

create trigger auth_challenges_retention after insert on auth_challenges for each row execute function enid.auth_prune();
create trigger auth_email_tokens_retention after insert on auth_email_tokens for each row execute function enid.auth_prune();
create trigger auth_sessions_retention after insert on auth_sessions for each row execute function enid.auth_prune();
