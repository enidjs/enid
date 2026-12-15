-- Enid migration 0027: backend operations, the writes Enid makes to a backend it does not own
-- (BUILD_PLAN B1-5; the connectors proposal, docs/proposals/2026-12-14-connectors.md §4.4; threats
-- T-47, T-51). Security-critical. Additive only: two new tables.
--
-- 1. backend_operations: one row per write a caller asked for, recorded once and never changed
--    (append-only, as audit_log): which operation, its validated input and the sentence a person
--    approves (filled from that input by a template, never by a model), who asked and from which
--    run, whether the run was tainted, the idempotency key, and whether an allowance approved it.
--    When the operation sends personal data, the input and the sentence are sealed together
--    (AES-GCM, as personal fields are, T-15) and both clear columns are null.
-- 2. backend_operation_steps: what happened to it, one row per step, also never changed. An
--    operation has at most one decision (approved or rejected), one start and one end (succeeded,
--    failed or uncertain): a unique index per slot. A start needs an approval and an end needs a
--    start (a trigger). So a write is sent at most once: whoever records "started" first sends it,
--    and a second worker's insert fails. A write that timed out ends "uncertain" and is never
--    retried; one whose process stopped mid-call stays "started", also never retried.
--
-- Both tables carry org_id under forced row-level security, and the application role may only
-- select and insert. Erasing a sealed input is done by retiring its key, as for records.

create table backend_operations (
  id               uuid primary key,
  org_id           uuid not null references orgs(id),
  project_id       uuid not null,
  connector        text not null check (connector ~ '^[a-z][a-z0-9-]{0,39}$'),
  operation        text not null check (operation ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  kind             text not null check (kind in ('write', 'delete')),
  input            jsonb check (input is null or (jsonb_typeof(input) = 'object' and octet_length(input::text) <= 16384)),
  says             text check (says is null or char_length(says) between 1 and 2000),
  sealed           jsonb check (sealed is null or (jsonb_typeof(sealed) = 'object' and octet_length(sealed::text) <= 32768)),
  actor_type       text not null check (actor_type in ('user', 'agent', 'external-agent', 'app', 'system', 'visitor')),
  actor_id         text not null check (char_length(actor_id) between 1 and 200),
  run_id           text check (run_id is null or char_length(run_id) between 1 and 200),
  tainted          boolean not null,
  idempotency_key  text check (idempotency_key is null or idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  via_allowance    boolean not null default false,
  created_at       timestamptz not null default now(),
  foreign key (project_id, org_id) references projects (id, org_id),
  -- Either in the clear or sealed, never both, never neither.
  check ((sealed is null and input is not null and says is not null) or (sealed is not null and input is null and says is null)),
  -- An allowance never approves a delete, nor a tainted run's write, nor anyone but an agent.
  check (not via_allowance or (kind = 'write' and not tainted and actor_type = 'agent'))
);
create index backend_operations_recent on backend_operations (project_id, created_at desc, id desc);
create index backend_operations_allowance on backend_operations (project_id, actor_id, connector, operation, created_at)
  where via_allowance;

alter table backend_operations enable row level security;
alter table backend_operations force row level security;
create policy org_isolation on backend_operations using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on backend_operations to enid_app;
create trigger backend_operations_immutable before update or delete on backend_operations
  for each row execute function enid.forbid_mutation();

create table backend_operation_steps (
  id            bigint generated always as identity primary key,
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  operation_id  uuid not null references backend_operations (id),
  step          text not null check (step in ('approved', 'rejected', 'started', 'succeeded', 'failed', 'uncertain')),
  slot          text generated always as (
                  case when step in ('approved', 'rejected') then 'decision'
                       when step = 'started' then 'start'
                       else 'end' end) stored,
  by_whom       text not null check (char_length(by_whom) between 1 and 220),
  reason        text check (reason is null or char_length(reason) between 1 and 500),
  status        int check (status is null or status between 100 and 599),
  at            timestamptz not null default now(),
  foreign key (project_id, org_id) references projects (id, org_id)
);
-- One decision, one start, one end per operation.
create unique index backend_operation_steps_slot on backend_operation_steps (operation_id, slot);

alter table backend_operation_steps enable row level security;
alter table backend_operation_steps force row level security;
create policy org_isolation on backend_operation_steps using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on backend_operation_steps to enid_app;
create trigger backend_operation_steps_immutable before update or delete on backend_operation_steps
  for each row execute function enid.forbid_mutation();

-- A step belongs to its operation's project, and comes in order: a start needs an approval, an end
-- needs a start. (The unique index keeps each slot to one step.)
create function enid.backend_step_order() returns trigger language plpgsql as $$
declare
  owner_project uuid;
begin
  select o.project_id into owner_project from public.backend_operations o where o.id = new.operation_id;
  if owner_project is distinct from new.project_id then
    raise exception 'enid: a step belongs to its operation''s project';
  end if;
  if new.step = 'started' and not exists (
       select 1 from public.backend_operation_steps s where s.operation_id = new.operation_id and s.step = 'approved') then
    raise exception 'enid: backend operation % was not approved, so it does not start', new.operation_id;
  end if;
  if new.step in ('succeeded', 'failed', 'uncertain') and not exists (
       select 1 from public.backend_operation_steps s where s.operation_id = new.operation_id and s.step = 'started') then
    raise exception 'enid: backend operation % did not start, so it does not end', new.operation_id;
  end if;
  return new;
end $$;
create trigger backend_step_order before insert on backend_operation_steps
  for each row execute function enid.backend_step_order();
