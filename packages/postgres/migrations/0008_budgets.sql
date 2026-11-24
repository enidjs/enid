-- Enid migration 0008: budget limits set by owners, and runs that wait for approval
-- (BUILD_PLAN M3-10; SPEC §10 and §19.12; invariant I5; threat T-16). Security-critical.
--
-- Limits. An owner sets a limit per scope ('project', 'agent:<id>', 'task:<name>',
-- 'delivery:<kind>', 'ask-endpoint', 'link:<id>') and period:
--   'day' and 'month'  hard caps on spending (budgets rows, charged by enid.try_spend);
--   'run'              the most one run may spend; a run estimated above it waits for approval.
--
-- What the database guarantees:
-- 1. A budget period opened by the application role has the owner's limit. The application may
--    insert a budgets row only for the current day or month of a scope that has a limit, and the
--    limit it writes is replaced by that limit (enid.budget_open). It can no longer open a period
--    with a limit of its own.
-- 2. Every change to a limit is in the hash-chained audit log, written in the same transaction,
--    with the person who set it (set_by is "user:<id>"), and it applies to the open period at
--    once, never below what is already spent (enid.budget_limit_changed). That trigger function
--    updates budgets.limit_usd, which the application role may not, so it runs with its owner's
--    rights; no role may call it, and it runs only for a row change the application made.
-- 3. No spend exceeds the limit in force (I5, enid.try_spend and the budgets check, unchanged).
-- Limits are not deleted (no delete grant): to lift a cap, set a higher limit.
--
-- What it does not do: the operator API runs as the application role, so that role can change a
-- limit. Who may is decided in code (decide(): an owner or admin with step-up); the database
-- makes every change visible and attributable.
--
-- Task runs (0007) gain an id, an estimate, their cost, a decision, and four states:
-- waiting_approval and approved (a run estimated above its run limit waits for a person),
-- cancelled, and budget_stopped. A trigger allows only the forward transitions.

create table budget_limits (
  org_id      uuid not null references orgs(id),
  project_id  uuid not null references projects(id),
  scope       text not null check (scope ~ '^(project|ask-endpoint|(agent|task|delivery|link):[a-z0-9][a-z0-9._:-]{0,127})$'),
  period      text not null check (period in ('day', 'month', 'run')),
  limit_usd   numeric(12,6) not null check (limit_usd >= 0 and limit_usd <= 1000000),
  set_by      text not null check (set_by ~ '^user:[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$'),
  set_at      timestamptz not null default now(),
  primary key (project_id, scope, period)
);

alter table budget_limits enable row level security;
alter table budget_limits force row level security;
create policy org_isolation on budget_limits using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on budget_limits to enid_app;
grant update (limit_usd, set_by, set_at) on budget_limits to enid_app;

-- No role but the owner creates objects in the public schema (the default on PostgreSQL 15 and
-- later; PostgreSQL 14 lets every role create there). The trigger function below resolves names
-- in pg_catalog first and then public, so nothing a role creates can stand in for them.
revoke create on schema public from public;

-- 1. The application opens a period only with the owner's limit.
create or replace function enid.budget_open() returns trigger
language plpgsql as $$
declare
  lim numeric;
  current_start date := case new.period
                          when 'day' then (now() at time zone 'UTC')::date
                          else date_trunc('month', now() at time zone 'UTC')::date
                        end;
begin
  if current_user <> 'enid_app' then
    return new; -- the privileged roles (migrations, maintenance) are not limited here
  end if;
  if new.org_id is distinct from enid.current_org() then
    return new; -- another tenant's row: row-level security refuses it
  end if;
  if new.period_start <> current_start then
    raise exception 'enid: only the current % of a budget can be opened', new.period;
  end if;
  select l.limit_usd into lim from budget_limits l
   where l.project_id = new.project_id and l.scope = new.scope and l.period = new.period;
  if lim is null then
    raise exception 'enid: % has no % limit; an owner sets one first', new.scope, new.period;
  end if;
  new.limit_usd := lim;
  new.spent_usd := 0;
  return new;
end $$;

create trigger budgets_open before insert on budgets
  for each row execute function enid.budget_open();

-- 2. A limit change is audited and applies to the open period at once.
create or replace function enid.budget_limit_changed() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.project_id <> old.project_id
                           or new.scope <> old.scope or new.period <> old.period) then
    raise exception 'enid: a budget limit keeps its project, scope, and period';
  end if;
  update public.budgets b
     set limit_usd = greatest(new.limit_usd, b.spent_usd)
   where b.org_id = new.org_id and b.project_id = new.project_id and b.scope = new.scope and b.period = new.period
     and b.period_start = case new.period
                            when 'day' then (now() at time zone 'UTC')::date
                            else date_trunc('month', now() at time zone 'UTC')::date
                          end;
  insert into public.audit_log (org_id, project_id, actor_type, actor_id, action, target, decision, reason)
  values (new.org_id, new.project_id, 'user', substr(new.set_by, 6), 'budget.set',
          new.scope || ' ' || new.period || ' ' || new.limit_usd::text, 'allow', 'limit_set');
  return new;
end $$;

revoke all on function enid.budget_limit_changed() from public;

create trigger budget_limits_changed after insert or update on budget_limits
  for each row execute function enid.budget_limit_changed();

-- Task runs: an id, an estimate, a cost, a decision, and the new states.
alter table task_runs add column id uuid not null default gen_random_uuid();
alter table task_runs add constraint task_runs_id unique (id);
alter table task_runs add column estimate_usd numeric(12,6) check (estimate_usd >= 0);
alter table task_runs add column cost_usd numeric(12,6) not null default 0 check (cost_usd >= 0);
alter table task_runs add column decided_by text check (length(decided_by) <= 200);
alter table task_runs add column decided_at timestamptz;
alter table task_runs drop constraint task_runs_status_check;
alter table task_runs add constraint task_runs_status_check
  check (status in ('waiting_approval', 'approved', 'running', 'succeeded', 'failed', 'cancelled', 'budget_stopped'));
alter table task_runs drop constraint task_runs_finished;
alter table task_runs add constraint task_runs_finished
  check ((status in ('succeeded', 'failed', 'cancelled', 'budget_stopped')) = (finished_at is not null));
grant update (cost_usd, decided_by, decided_at) on task_runs to enid_app;

create or replace function enid.task_run_transition() returns trigger
language plpgsql as $$
begin
  if old.status in ('succeeded', 'failed', 'cancelled', 'budget_stopped') then
    raise exception 'enid: task run % has finished (%); it does not change', old.id, old.status;
  end if;
  if new.status <> old.status and not (
       (old.status = 'waiting_approval' and new.status in ('approved', 'cancelled'))
    or (old.status = 'approved' and new.status in ('running', 'cancelled'))
    or (old.status = 'running' and new.status in ('succeeded', 'failed', 'budget_stopped'))
  ) then
    raise exception 'enid: a task run cannot go from % to %', old.status, new.status;
  end if;
  if new.cost_usd < old.cost_usd then
    raise exception 'enid: a run''s recorded cost only grows';
  end if;
  return new;
end $$;

create trigger task_runs_transition before update on task_runs
  for each row execute function enid.task_run_transition();
