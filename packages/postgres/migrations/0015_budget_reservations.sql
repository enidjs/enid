-- Enid migration 0015: reserve, then settle (M4-1; SPEC §10, R-BUDGET, invariant I5).
-- Security-critical.
--
-- A model call's cost is known only after it. So the gateway first reserves the call's worst case
-- (enid.try_spend, as any spend, on today's and this month's budget of every scope the run is
-- charged to), makes the call, then settles: the reservation is marked with what the call
-- actually cost, and the difference goes back to exactly the budget rows it was taken from. A
-- call starts only when its worst case is already paid for, so concurrent runs cannot overshoot.
--
-- What the database guarantees:
-- 1. A reservation is settled at most once, never for more than it reserved, and only its
--    settled_usd and settled_at change (the reservation trigger).
-- 2. Settling refunds the difference to the budgets the reservation names, in the same
--    transaction (enid.settle). It runs as the caller: under row-level security, with the
--    application's own grants, so it is no SECURITY DEFINER function (checkTenancy).
-- What it does not do: the application role could already lower spent_usd (0001 grants it
-- UPDATE on that column for try_spend), so the database does not stop a compromised application
-- from under-counting. Budgets stop runaway agents in honest code; the application is trusted
-- with them, as before.

create table budget_reservations (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id),
  project_id    uuid not null,
  budget_ids    uuid[] not null check (cardinality(budget_ids) between 1 and 64),
  reserved_usd  numeric(12,6) not null check (reserved_usd >= 0),
  settled_usd   numeric(12,6) check (settled_usd >= 0 and settled_usd <= reserved_usd),
  created_at    timestamptz not null default now(),
  settled_at    timestamptz,
  check ((settled_usd is null) = (settled_at is null)),
  foreign key (project_id, org_id) references projects (id, org_id)
);
create index budget_reservations_open on budget_reservations (project_id, created_at) where settled_usd is null;

alter table budget_reservations enable row level security;
alter table budget_reservations force row level security;
create policy org_isolation on budget_reservations using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on budget_reservations to enid_app;
grant update (settled_usd, settled_at) on budget_reservations to enid_app;

-- 1. Settled once, and nothing else changes.
create or replace function enid.reservation_settle_once() returns trigger
language plpgsql as $$
begin
  if old.settled_usd is not null then
    raise exception 'enid: reservation % is settled already', old.id;
  end if;
  if new.id <> old.id or new.org_id <> old.org_id or new.project_id <> old.project_id
     or new.budget_ids <> old.budget_ids or new.reserved_usd <> old.reserved_usd or new.created_at <> old.created_at then
    raise exception 'enid: a reservation changes only by being settled';
  end if;
  return new;
end $$;

create trigger budget_reservations_settle_once before update on budget_reservations
  for each row execute function enid.reservation_settle_once();

-- 2. Settle: mark what the call cost, and refund the rest to the budgets it was reserved from.
-- The project is checked too, so one project cannot settle another's reservation. Budget rows
-- are refunded one at a time in the order the reservation took them (the order enid.try_spend
-- locked them in), so a settle and a concurrent reserve lock in the same order and cannot deadlock.
create or replace function enid.settle(p_project uuid, p_reservation uuid, p_actual numeric) returns numeric
language plpgsql as $$
declare
  ids uuid[];
  reserved numeric;
  refund numeric;
  n int;
begin
  if p_actual is null or p_actual < 0 then
    raise exception 'enid: a settled amount is non-negative';
  end if;
  update public.budget_reservations
     set settled_usd = p_actual, settled_at = now()
   where id = p_reservation and project_id = p_project and settled_usd is null and p_actual <= reserved_usd
  returning budget_ids, reserved_usd into ids, reserved;
  if not found then
    raise exception 'enid: reservation % does not exist in this project, is settled already, or reserved less than %', p_reservation, p_actual;
  end if;
  refund := reserved - p_actual;
  if refund > 0 then
    for i in 1 .. cardinality(ids) loop
      update public.budgets set spent_usd = spent_usd - refund where id = ids[i] and spent_usd >= refund;
      get diagnostics n = row_count;
      if n <> 1 then
        raise exception 'enid: reservation % names a budget that holds less than its refund', p_reservation;
      end if;
    end loop;
  end if;
  return refund;
end $$;
