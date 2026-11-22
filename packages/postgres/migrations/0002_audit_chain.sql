-- Enid migration 0002: one unforkable audit chain per organization (invariant I4, threat T-19).
--
-- Defect fixed: 0001 found the chain's newest entry by the highest seq, but seq is assigned before
-- the trigger takes the per-organization lock. Concurrent appends could commit out of seq order,
-- and a later append then linked to the wrong entry, forking the chain.
--
-- This migration:
--   1. Adds chain_pos, the entry's position in its organization's chain, assigned under the lock.
--      unique (org_id, chain_pos) makes a fork impossible even if the lock is bypassed: an insert
--      that cannot see the newest entry (for example under REPEATABLE READ) fails instead.
--   2. Adds hash_version. Entries written from now on use version 2, which also covers chain_pos
--      and at, and length-prefixes every field so text cannot move between fields unnoticed.
--      Entries written before this migration keep version 1 and still verify.
--   3. Makes the database clock authoritative for at.
--
-- packages/postgres/src/audit.ts recomputes both versions. Change the two together.

alter table audit_log
  add column chain_pos bigint,
  add column hash_version smallint not null default 1;  -- every existing entry is version 1

-- Number existing entries in seq order. The table forces row-level security on its owner, and
-- history is append-only, so both guards are lifted for this one statement and restored before
-- the migration's transaction commits.
alter table audit_log no force row level security;
alter table audit_log disable trigger audit_log_immutable;
update audit_log a
   set chain_pos = r.pos
  from (select seq, row_number() over (partition by org_id order by seq) as pos from audit_log) r
 where a.seq = r.seq;
alter table audit_log enable trigger audit_log_immutable;
alter table audit_log force row level security;

alter table audit_log
  alter column chain_pos set not null,
  alter column hash_version set default 2,
  add constraint audit_log_chain_pos_positive check (chain_pos > 0),
  add constraint audit_log_hash_version_known check (hash_version in (1, 2)),
  add constraint audit_log_chain_unique unique (org_id, chain_pos);

-- One field of the version 2 hash input: '-' for null, otherwise "<byte length>:<text>".
create or replace function enid.audit_field(v text) returns text
language sql immutable as $$
  select case when v is null then '-' else octet_length(v)::text || ':' || v end
$$;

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
  new.hash_version := 2;
  new.at           := now();
  new.hash := encode(sha256(convert_to(
    'enid.audit.v2'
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
    || '|' || enid.audit_field(new.cost_usd::text),
    'UTF8')), 'hex');
  return new;
end $$;

grant execute on function enid.audit_field(text) to enid_app;
