-- Enid migration 0014: front-door visits are kept 90 days (M3-14 follow-up).
--
-- agent_visits (0001, 0011) grows with every hit on the front door, and nothing deleted from it.
-- Each new visit now removes at most 100 of the same organization's and project's visits older
-- than 90 days, so a project's visits stay about 90 days deep without a scheduled job.
--
-- The application role still has no DELETE on the table (I1): the deletion runs in the trigger
-- function, with its owner's rights. Nobody may call that function (EXECUTE is revoked from
-- PUBLIC), so checkTenancy's rule that the application cannot run a SECURITY DEFINER function
-- holds as it is. A trigger fires whatever the inserting role's privileges on its function. The
-- function deletes only rows of the visit's own organization and project; forced row-level
-- security applies to its owner too. Its search_path is pinned, and every name is qualified.
--
-- A project that receives no new visits keeps its old ones until the next.

create function enid.prune_old_visits() returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
begin
  delete from public.agent_visits
   where id in (select v.id
                  from public.agent_visits v
                 where v.org_id = new.org_id
                   and v.project_id = new.project_id
                   and v.at < pg_catalog.now() - interval '90 days'
                 order by v.at
                 limit 100
                   for update skip locked); -- visits arriving together share the old rows, not wait on each other
  return null;
end
$$;

revoke all on function enid.prune_old_visits() from public;

create trigger agent_visits_retention
  after insert on agent_visits
  for each row execute function enid.prune_old_visits();
