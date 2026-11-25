-- Enid migration 0013: a project's rows belong to its organization (M3-14 follow-up).
--
-- Every tenant table with a project_id referenced projects(id) alone, so a row could carry one
-- organization's org_id and another organization's project_id: row-level security checks org_id
-- only. Each such foreign key becomes (project_id, org_id) -> projects (id, org_id), so the
-- database refuses a row whose org_id is not its project's. Nothing else changes: no data, no
-- grant, no policy. checkTenancy (src/tenancy.ts) now reports a table that lacks this key.
--
-- audit_log keeps its nullable, unreferenced project_id: it records events about projects that
-- may be gone.

alter table public.projects add constraint projects_id_org_key unique (id, org_id);

do $$
declare
  t record;
  bad bigint;
begin
  for t in
    select c.relname as tbl, k.conname as fk
      from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_namespace n on n.oid = c.relnamespace
     where k.contype = 'f'
       and k.confrelid = 'public.projects'::regclass
       and k.conparentid = 0 -- a partition's copy of a key goes with its parent's
       and n.nspname = 'public'
       and array_length(k.conkey, 1) = 1
       and (select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum = k.conkey[1]) = 'project_id'
       and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped)
     order by c.relname
  loop
    -- A clear refusal first. (The new key's own check also refuses any mismatched row, including
    -- rows that row-level security hides from a non-superuser admin.)
    execute format('select count(*) from public.%I x join public.projects p on p.id = x.project_id where x.org_id <> p.org_id', t.tbl) into bad;
    if bad > 0 then
      raise exception 'enid: % has % row(s) whose org_id is not their project''s organization. Each row''s org_id must be its project''s: correct or remove those rows, then run the migrations again.', t.tbl, bad;
    end if;
    execute format('alter table public.%I drop constraint %I', t.tbl, t.fk);
    execute format('alter table public.%I add constraint %I foreign key (project_id, org_id) references public.projects (id, org_id)', t.tbl, t.tbl || '_project_org_fkey');
  end loop;
end $$;
