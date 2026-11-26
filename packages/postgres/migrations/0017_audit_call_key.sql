-- Enid migration 0017: an audit entry names the call it records (M4-7; threats T-08, T-09, T-19).
--
-- An action call is audited with its idempotency key, the one key a call keeps across a retry or
-- a run resumed after a crash. With it, the decision that ended a call can be found for that call
-- exactly: by position alone, a call decided twice (a resume) or not at all (input that did not
-- parse) shifts every later match, and a refusal is credited to the wrong call.
--
-- This migration:
--   1. Adds call_key: null for entries that record no call. Its shape is the idempotency key's,
--      16 to 128 letters, digits, and _.:-. Enid's runner makes its keys from run and call ids; an
--      outside caller chooses its own, and must send a random one (a new UUID per call), never
--      data: the log is append-only, so nothing written here can be erased.
--   2. Adds hash version 3, which also covers call_key. Entries written before keep their
--      version (1 or 2) and still verify. Only a version 3 entry may hold a key: versions 1 and 2
--      do not hash it, so a key on one could be attached unseen (the verifier reports it too).
--   3. Takes the table lock for a moment only. Adding a nullable column is metadata alone, and the
--      constraints are added NOT VALID, so nothing scans the table while writers wait; 0018
--      validates them in its own transaction, which does not block appends. lock_timeout stops
--      the migration, instead of every audited call, if a long reader holds the table.
--
-- Deploy this with the audit.ts that knows version 3: an older verifier reports every new entry
-- as an unknown hash version. packages/postgres/src/audit.ts recomputes every version. Change
-- the two together.

set local lock_timeout = '5s';

alter table audit_log
  add column call_key text,
  add constraint audit_log_call_key_shape check (call_key is null or call_key ~ '^[A-Za-z0-9_.:-]{16,128}$') not valid,
  add constraint audit_log_call_key_versioned check (call_key is null or hash_version >= 3) not valid,
  drop constraint audit_log_hash_version_known,
  add constraint audit_log_hash_version_known check (hash_version in (1, 2, 3)) not valid,
  alter column hash_version set default 3;

create or replace function enid.audit_chain() returns trigger
language plpgsql as $$
declare
  tail_pos  bigint;
  tail_hash text;
begin
  -- Serialize appends per organization; the tail is read after the lock, by position.
  perform pg_advisory_xact_lock(hashtext(new.org_id::text));
  select a.chain_pos, a.hash into tail_pos, tail_hash
    from audit_log a
   where a.org_id = new.org_id
   order by a.chain_pos desc
   limit 1;

  new.chain_pos    := coalesce(tail_pos, 0) + 1;
  new.prev_hash    := tail_hash;
  new.hash_version := 3;
  new.at           := now();
  new.hash := encode(sha256(convert_to(
    'enid.audit.v3'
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
    || '|' || enid.audit_field(new.call_key),
    'UTF8')), 'hex');
  return new;
end $$;
