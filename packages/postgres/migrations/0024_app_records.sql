-- 0024: records an app can use (Track A, A1). Additive only (site migrations from 0024 only add).
--
-- A record may now belong to one of the app's signed-in customers (an Enid Auth visitor account),
-- be changed after it is stored, and be archived. Archiving is a soft delete: the app role still
-- cannot delete a row, and an archived record stays until its retention ends or an audited
-- maintenance job erases it.
--
-- - owner_account_id: the visitor account that owns the record; null for a form's or staff's
--   record. It must be an account of the same project (auth_accounts_project_key), so a record
--   cannot name another project's account. Which records a visitor may read or change is decided
--   in the application (decide(), records.own.*), and every visitor query also filters on it.
-- - updated_at: when the record was last changed, null until then.
-- - archived_at: when it was archived, null while it is live.
--
-- packages/core/src/contracts.ts CAPABILITIES gains records.own.read and records.own.write. No role
-- grants them, and an operator token carries only scopes within its user's grants, so no token is
-- issued with them; the check lists every capability so that the database and the code keep the
-- same list, in the same order (constants-match.test.mjs). The check is redefined (dropped and
-- added again, wider), which the additive rule allows.

alter table records
  add column owner_account_id uuid,
  add column updated_at timestamptz,
  add column archived_at timestamptz;

alter table records add constraint records_owner_account
  foreign key (owner_account_id, project_id) references auth_accounts (id, project_id);

alter table records add constraint records_updated_after_created check (updated_at is null or updated_at >= created_at);
alter table records add constraint records_archived_after_created check (archived_at is null or archived_at >= created_at);

-- A visitor's list: their records of one collection, newest first.
create index records_owner on records (project_id, collection, owner_account_id, created_at desc, id desc);

alter table operator_tokens drop constraint operator_tokens_scopes_check;
alter table operator_tokens add constraint operator_tokens_scopes_check check (
  cardinality(scopes) between 1 and 16
  and scopes <@ array['graph.read','pages.write','data.read','data.write','records.create','records.own.read','records.own.write',
                      'leads.read','logic.write','components.write','modules.write','publish','rollback','analytics.read',
                      'net.fetch','secrets.use','links.manage','agents.manage','policy.manage']::text[]);
