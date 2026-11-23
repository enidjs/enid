-- 0004: the records.create capability (BUILD_PLAN M3-2).
--
-- packages/core/src/contracts.ts CAPABILITIES gains records.create: storing one record through a
-- published form. No role grants it, and an operator token carries only scopes within its user's
-- current grants, so no token is issued with it; the check lists every capability so that the
-- database and the code keep the same list, in the same order (constants-match.test.mjs).

alter table operator_tokens drop constraint operator_tokens_scopes_check;
alter table operator_tokens add constraint operator_tokens_scopes_check check (
  cardinality(scopes) between 1 and 16
  and scopes <@ array['graph.read','pages.write','data.read','data.write','records.create','leads.read','logic.write',
                      'components.write','modules.write','publish','rollback','analytics.read',
                      'net.fetch','secrets.use','links.manage','agents.manage','policy.manage']::text[]);
