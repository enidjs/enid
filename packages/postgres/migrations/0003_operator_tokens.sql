-- Enid migration 0003: operator tokens (BUILD_PLAN M2-4; threat T-07; acceptance A2.4).
--
-- Scoped, short-lived bearer tokens for the operator API, the operator MCP endpoint, and the CLI.
--   - Only the SHA-256 hash of a token is stored. The token is shown once, when it is minted.
--   - A token belongs to one project and one audience (the deployment's resource URL), acts for
--     one user, and carries a subset of that user's capabilities as its scopes.
--   - It lives at most 24 hours, measured on the database clock.
--   - Revocation sets revoked_at, once. Nothing else about a token ever changes, and nothing is
--     deleted (no delete grant, as everywhere).
--
-- change_sets.actor_token_id records the token a change set was proposed with, so approval and
-- publish decide again with that token's scopes, and revoking the token stops its change sets.

create table operator_tokens (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  actor_type  text not null check (actor_type = 'user'),
  actor_id    text not null check (length(actor_id) between 1 and 128),
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  -- The capability names of packages/core/src/contracts.ts CAPABILITIES (checked by constants-match.test.mjs).
  scopes      text[] not null check (
                cardinality(scopes) between 1 and 16
                and scopes <@ array['graph.read','pages.write','data.read','data.write','leads.read','logic.write',
                                    'components.write','modules.write','publish','rollback','analytics.read',
                                    'net.fetch','secrets.use','links.manage','agents.manage','policy.manage']::text[]),
  audience    text not null check (length(audience) between 1 and 512),
  label       text not null default '' check (length(label) <= 80),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  constraint operator_tokens_lifetime check (expires_at > created_at and expires_at <= created_at + interval '24 hours'),
  constraint operator_tokens_revoked_after_created check (revoked_at is null or revoked_at >= created_at)
);
create index operator_tokens_owner on operator_tokens (project_id, actor_id, created_at desc);

alter table operator_tokens enable row level security;
alter table operator_tokens force row level security;
create policy org_isolation on operator_tokens using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on operator_tokens to enid_app;
-- The application may revoke a token and nothing more.
grant update (revoked_at) on operator_tokens to enid_app;

-- A revoked token stays revoked, and revocation is the only change a token row accepts.
create function enid.operator_tokens_guard() returns trigger language plpgsql as $$
begin
  if old.revoked_at is not null then
    raise exception 'operator token % is already revoked; mint a new token instead', old.id;
  end if;
  if new.revoked_at is null or (to_jsonb(new) - 'revoked_at') <> (to_jsonb(old) - 'revoked_at') then
    raise exception 'operator tokens change only by revocation';
  end if;
  return new;
end $$;
create trigger operator_tokens_guard before update on operator_tokens for each row execute function enid.operator_tokens_guard();
create trigger operator_tokens_no_delete before delete on operator_tokens for each row execute function enid.forbid_mutation();

alter table change_sets
  add column actor_token_id uuid references operator_tokens(id),
  add constraint change_sets_token_actor check (actor_token_id is null or actor_type = 'user');
