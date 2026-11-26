-- Enid migration 0016: taint that outlasts the run, and runs the agent runner can use (M4-2).
-- Security-critical.
--
-- A run that reads untrusted content (a visitor's form, an imported page, another agent's message)
-- is tainted, and decide() refuses it the TAINT_REVOKED capabilities. Taint must also outlast the
-- run: a change set a tainted run proposed is marked, so only a person may approve or publish it,
-- and the node revisions it publishes are marked, so a later run that reads that text is tainted
-- in turn.
--
-- What the database guarantees:
-- 1. change_sets.tainted and node_revs.tainted exist and default to false. node_revs is already
--    append-only (0001), so a revision's mark never changes.
-- 2. tainted is one-way on change_sets and on runs: it may become true, never false again. The
--    application role holds UPDATE on both tables (0001), so without these triggers it could
--    clear a mark.
-- 3. runs gain what the runner needs: the agent's install node, a lease (at most maxConcurrency
--    live leases per agent, enforced by the adapter; an expired lease frees its place), the
--    statuses a run can end with, and a checkpoint of at most 1 MiB.
-- 4. projects.agents_stopped: the stop-agents switch (SECURITY-MODEL section 8). The runner reads
--    it before every turn and every tool call, and a stopped run ends with status 'stopped'.
-- 5. change_sets.actor_run_id: the run a change set came from, so publish decides as that run.
-- What it does not do: the marks are set by the application (the change-set service, the
-- runner); the database keeps them from being cleared, not from being left unset.

alter table change_sets add column tainted boolean not null default false;
alter table node_revs   add column tainted boolean not null default false;

-- 2. One-way taint.
create or replace function enid.taint_one_way() returns trigger
language plpgsql as $$
begin
  if old.tainted and not new.tainted then
    raise exception 'enid: % % is tainted, and taint is never cleared', tg_table_name, old.id
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

create trigger change_sets_taint_one_way before update on change_sets
  for each row execute function enid.taint_one_way();
create trigger runs_taint_one_way before update on runs
  for each row execute function enid.taint_one_way();

-- 3. Runs for the runner. An install is an agent node in the graph (M4-2), so a run names that
-- node; agent_install_id (0001, never used) is no longer required.
alter table runs alter column agent_install_id drop not null;
alter table runs add column agent_node text check (agent_node ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$');
-- The agent a run runs (its manifest id): maxConcurrency counts leases per agent, across its installs.
alter table runs add column agent text check (agent ~ '^[a-z0-9][a-z0-9.-]*$');
alter table runs add constraint runs_names_its_agent check (agent_node is not null or agent_install_id is not null);
alter table runs add column lease_holder uuid;
alter table runs add column lease_until timestamptz;
alter table runs add constraint runs_lease_whole check ((lease_holder is null) = (lease_until is null));
alter table runs add constraint runs_checkpoint_size check (checkpoint is null or octet_length(checkpoint::text) <= 1048576);
alter table runs drop constraint runs_status_check;
alter table runs add constraint runs_status_check check (status in (
  'queued','running','waiting_approval','succeeded','failed','cancelled','budget_stopped',
  'stopped','max_turns','max_tool_calls','max_seconds'));
create index runs_live_leases on runs (project_id, agent, lease_until) where lease_until is not null;

-- 5. The run a change set was proposed in, so publishing an auto-approved one decides as that run.
alter table change_sets add column actor_run_id uuid;

-- 4. The stop-agents switch.
alter table projects add column agents_stopped boolean not null default false;
