-- Enid migration 0026: the backend.read and backend.write capabilities (BUILD_PLAN B1-1; the
-- connectors proposal, docs/proposals/2026-12-14-connectors.md §4.2). Security-critical.
-- Additive only: one check constraint redefined (a drop and a create of the same name), allowing
-- two more names. Nothing the previous image uses goes.
--
-- packages/core/src/contracts.ts CAPABILITIES gains backend.read and backend.write: calling a
-- connector's read operations, and its write and delete operations. No role grants them, and an
-- operator token carries only scopes within its user's current grants, so no token is issued with
-- them yet; the check lists every capability so that the database and the code keep the same list,
-- in the same order (constants-match.test.mjs).

alter table operator_tokens drop constraint operator_tokens_scopes_check;
alter table operator_tokens add constraint operator_tokens_scopes_check check (
  cardinality(scopes) between 1 and 16
  and scopes <@ array['graph.read','pages.write','data.read','data.write','records.create','records.own.read','records.own.write',
                      'leads.read','logic.write','components.write','modules.write','publish','rollback','analytics.read',
                      'net.fetch','secrets.use','links.manage','agents.manage','policy.manage','memory.write',
                      'backend.read','backend.write']::text[]);
