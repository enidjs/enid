-- Enid migration 0029: tokens for connected agents (docs/proposals/2026-12-21-rattle.md R1-2; threats
-- T-07 and T-63). Security-critical. Additive only: one new column, and two check constraints redefined.
--
-- A person can make an operator token for an agent they connect, such as Claude. Whoever presents it
-- is that agent, an outside caller acting for the person, and never the person: what it proposes
-- waits for someone signed in, and it publishes nothing.
--
-- - actor_type is then 'external-agent', actor_id is 'external-agent <agent>:<person>', and acts_for
--   is the person. A person's own token is as before, with acts_for null.
-- - An image before this one reads only actor_id, as a user's. No id has a space, so during an upgrade,
--   or after going back to that image, it refuses such a token instead of taking it for the person's.
-- - A change set proposed with an agent's token names the token, as a person's does, so the token's
--   scopes and its revocation still count when the change is decided again.

alter table operator_tokens add column acts_for text check (length(acts_for) between 1 and 128);

alter table operator_tokens drop constraint operator_tokens_actor_type_check;
alter table operator_tokens add constraint operator_tokens_actor_type_check check (
  (actor_type = 'user' and acts_for is null)
  or (actor_type = 'external-agent' and acts_for is not null
      and actor_id ~ '^external-agent [a-z][a-z0-9-]{0,39}:' and substr(actor_id, strpos(actor_id, ':') + 1) = acts_for));

-- A person's tokens are listed with their agents'; operator_tokens_owner covers the ones of their own.
create index operator_tokens_acts_for on operator_tokens (project_id, acts_for, created_at desc) where acts_for is not null;

alter table change_sets drop constraint change_sets_token_actor;
alter table change_sets add constraint change_sets_token_actor check (
  actor_token_id is null or actor_type in ('user', 'external-agent'));
