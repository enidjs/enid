-- Enid migration 0021: autonomy per change class and evolution history (BUILD_PLAN M4-6; SPEC
-- §9, §19.7; design E10, E11). Needs the owner's review.
--
-- 1. autonomy_levels is replaced. The 0001 table was never read or written, and it keyed rows by
--    an agent_installs table nothing uses. An install is an agent node of the published graph, so
--    the new table is keyed by (project_id, agent_node, change_class). It keeps the level, the
--    streak of kept approvals (0 to 20), the pin, and the last 20 moves for the digest. The level a
--    run gets is the lowest of this level, the install's, and the manifest's max: that is computed
--    in the policy context, never stored.
-- 2. change_sets keeps low_risk, the part of its classification the change class needs
--    (classify() computes it; never from input).
-- 3. A rejection, once stored, is not changed (the 0019 review): its reason and kind are set once.
-- 4. change_sets gains its history: evidence (a typed list of what prompted it, at most 20),
--    checks (what covered it), cost_usd (the proposing run's cost), and outcome (kept,
--    rolled_back, rejected, or superseded), which is set once: the trigger refuses to replace one.

drop table autonomy_levels;

create table autonomy_levels (
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  agent_node    text not null check (agent_node ~ '^agent:[A-Za-z0-9._:-]{1,190}$'),
  change_class  text not null check (change_class ~ '^(content|structure|data|logic|code|security)\.r[0-6](\.meta)?$'),
  level         text not null check (level in ('L0', 'L1', 'L2', 'L3')),
  clean_streak  int not null default 0 check (clean_streak between 0 and 20),
  pinned        boolean not null default false,
  updated_at    timestamptz not null default now(),
  last_change   jsonb check (last_change is null or (jsonb_typeof(last_change) = 'object' and octet_length(last_change::text) <= 1024)),
  moves         jsonb not null default '[]' check (jsonb_typeof(moves) = 'array' and jsonb_array_length(moves) <= 20 and octet_length(moves::text) <= 8192),
  primary key (project_id, agent_node, change_class),
  foreign key (project_id, org_id) references projects (id, org_id)
);

alter table autonomy_levels enable row level security;
alter table autonomy_levels force row level security;
create policy org_isolation on autonomy_levels using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on autonomy_levels to enid_app;
grant update (level, clean_streak, pinned, updated_at, last_change, moves) on autonomy_levels to enid_app;

alter table change_sets add column low_risk boolean not null default false;

create function enid.change_sets_rejection_once() returns trigger language plpgsql as $$
begin
  if old.rejection_kind is not null
     and (new.rejection_kind is distinct from old.rejection_kind or new.rejection_reason is distinct from old.rejection_reason) then
    raise exception 'change set % was already rejected (%); a rejection is not changed', old.id, old.rejection_kind;
  end if;
  return new;
end $$;
create trigger change_sets_rejection_once before update of rejection_kind, rejection_reason on change_sets
  for each row execute function enid.change_sets_rejection_once();

alter table change_sets add column evidence jsonb not null default '[]'
  check (jsonb_typeof(evidence) = 'array' and jsonb_array_length(evidence) <= 20 and octet_length(evidence::text) <= 16384);
alter table change_sets add column checks jsonb
  check (checks is null or (jsonb_typeof(checks) = 'object' and octet_length(checks::text) <= 16384));
alter table change_sets add column cost_usd numeric(14, 6)
  check (cost_usd is null or cost_usd >= 0);
alter table change_sets add column outcome jsonb
  check (outcome is null or (jsonb_typeof(outcome) = 'object'
         and outcome->>'kind' in ('kept', 'rolled_back', 'rejected', 'superseded')
         and octet_length(outcome::text) <= 4096));

create function enid.change_sets_outcome_once() returns trigger language plpgsql as $$
begin
  if old.outcome is not null and new.outcome is distinct from old.outcome then
    raise exception 'change set % already has an outcome (%); an outcome is set once', old.id, old.outcome->>'kind';
  end if;
  return new;
end $$;
create trigger change_sets_outcome_once before update of outcome on change_sets
  for each row execute function enid.change_sets_outcome_once();
