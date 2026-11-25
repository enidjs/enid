/**
 * Cross-tenant catalog check (BUILD_PLAN M0-8, threat T-01, acceptance A0.2).
 *
 * Reads the PostgreSQL catalog and reports every way the application role could reach another
 * tenant's rows. CI fails on any violation, so a new table without forced row-level security or
 * an org_id policy cannot be merged.
 *
 * For every table, in every non-system schema:
 *   - it has a uuid org_id column that is not null;
 *   - row-level security is enabled and forced (so even the owner is subject to it);
 *   - exactly one permissive policy reaches enid_app: FOR ALL, with USING and WITH CHECK both
 *     exactly (org_id = enid.current_org()). Permissive policies are OR-ed, so a second one
 *     would widen access. Restrictive policies may be added;
 *   - enid_app cannot DELETE or TRUNCATE it (I1);
 *   - if it has a project_id, that column and org_id reference projects (id, org_id) together, so
 *     no row can name another organization's project (migration 0013).
 * And:
 *   - no view or materialized view is readable by enid_app, unless it is security_invoker
 *     (a view otherwise runs with its owner's rights and skips row-level security);
 *   - no SECURITY DEFINER function is executable by enid_app (it would run as its owner).
 *
 * Exemptions are tables that hold no tenant data. Each must be unreachable by enid_app.
 */
import { NAMES } from "@enidjs/core";

export interface CatalogSession {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

export interface TenancyViolation {
  /** schema.name of the table, view, or function. */
  readonly object: string;
  readonly problem: string;
  readonly fix: string;
}

export interface TenancyReport {
  readonly violations: readonly TenancyViolation[];
  /** Tables checked against the tenant rules, excluding exemptions. */
  readonly tables: readonly string[];
}

/** Tables with no tenant data. Adding one here needs a code owner's review (.github/CODEOWNERS). */
export const TENANCY_EXEMPT: Readonly<Record<string, string>> = {
  [`${NAMES.dbSchema}.schema_migrations`]: "migration runner state (packages/postgres/src/migrate.ts)",
};

/** Tables whose project_id need not reference projects (id, org_id). Adding one needs a code owner's review. */
export const PROJECT_KEY_EXEMPT: Readonly<Record<string, string>> = {
  "public.audit_log": "records events about projects that may be gone: project_id is nullable and references nothing",
};

const APP_ROLE = NAMES.dbAppRole;
const EXPECTED_PREDICATE = `(org_id = ${NAMES.dbSchema}.current_org())`;
const squash = (expr: string | null): string => (expr ?? "").replace(/\s+/g, "");
const POLICY_SQL = (table: string) =>
  `create policy org_isolation on ${table} using ${EXPECTED_PREDICATE} with check ${EXPECTED_PREDICATE};`;

const USER_SCHEMAS = `n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'`;

interface TableRow {
  name: string;
  rls: boolean;
  forced: boolean;
  has_org: boolean;
  org_uuid: boolean;
  org_not_null: boolean;
  can_delete: boolean;
  any_privilege: boolean;
}

interface PolicyRow {
  table_name: string;
  policy: string;
  cmd: string;
  using_expr: string | null;
  check_expr: string | null;
}

export async function checkTenancy(
  session: CatalogSession,
  exempt: Readonly<Record<string, string>> = TENANCY_EXEMPT,
): Promise<TenancyReport> {
  const role = await session.query<{ ok: boolean }>(`select exists (select 1 from pg_roles where rolname = $1) as ok`, [APP_ROLE]);
  if (!role[0]?.ok) throw new Error(`Role ${APP_ROLE} does not exist. Run the migrations before checking tenancy.`);

  const tables = await session.query<TableRow>(
    `select n.nspname || '.' || c.relname as name,
            c.relrowsecurity as rls,
            c.relforcerowsecurity as forced,
            a.attname is not null as has_org,
            coalesce(a.atttypid = 'uuid'::regtype, false) as org_uuid,
            -- Not null, or a stored generated copy of a not-null column (orgs.org_id is "generated always as (id)").
            coalesce(a.attnotnull or (a.attgenerated = 's' and exists (
              select 1 from pg_attrdef d
                join pg_attribute src on src.attrelid = d.adrelid and src.attname = pg_get_expr(d.adbin, d.adrelid)
               where d.adrelid = c.oid and d.adnum = a.attnum and src.attnotnull)), false) as org_not_null,
            has_table_privilege($1, c.oid, 'DELETE, TRUNCATE') as can_delete,
            has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as any_privilege
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       left join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
      where c.relkind in ('r', 'p', 'f') and ${USER_SCHEMAS}
      order by 1`,
    [APP_ROLE],
  );

  // Permissive policies that apply to enid_app: to PUBLIC (role oid 0), or to a role enid_app is a member of.
  const policies = await session.query<PolicyRow>(
    `select n.nspname || '.' || c.relname as table_name, p.polname as policy, p.polcmd::text as cmd,
            pg_get_expr(p.polqual, p.polrelid) as using_expr,
            pg_get_expr(p.polwithcheck, p.polrelid) as check_expr
       from pg_policy p
       join pg_class c on c.oid = p.polrelid
       join pg_namespace n on n.oid = c.relnamespace
      where p.polpermissive
        and exists (select 1 from unnest(p.polroles) r(oid)
                     where case when r.oid = 0 then true else pg_has_role($1, r.oid, 'MEMBER') end)
      order by 1, 2`,
    [APP_ROLE],
  );

  // Tables with a project_id, and whether a foreign key takes (project_id, org_id) to projects (id, org_id).
  const projectKeys = await session.query<{ name: string; keyed: boolean }>(
    `select n.nspname || '.' || c.relname as name,
            exists (
              select 1 from pg_constraint k
               where k.conrelid = c.oid and k.contype = 'f' and k.confrelid = 'public.projects'::regclass and k.convalidated
                 and array(select a.attname::text from unnest(k.conkey) with ordinality u(num, ord)
                             join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.num order by u.ord) = array['project_id', 'org_id']
                 and array(select a.attname::text from unnest(k.confkey) with ordinality u(num, ord)
                             join pg_attribute a on a.attrelid = k.confrelid and a.attnum = u.num order by u.ord) = array['id', 'org_id']
            ) as keyed
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute p on p.attrelid = c.oid and p.attname = 'project_id' and not p.attisdropped
      where c.relkind in ('r', 'p') and ${USER_SCHEMAS}
      order by 1`,
  );

  const views = await session.query<{ name: string; kind: string }>(
    `select n.nspname || '.' || c.relname as name, c.relkind::text as kind
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('v', 'm') and ${USER_SCHEMAS}
        and has_table_privilege($1, c.oid, 'SELECT')
        and not (c.relkind = 'v' and coalesce(c.reloptions @> array['security_invoker=true'], false))
      order by 1`,
    [APP_ROLE],
  );

  const definers = await session.query<{ name: string }>(
    `select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where p.prosecdef and ${USER_SCHEMAS} and has_function_privilege($1, p.oid, 'EXECUTE')
      order by 1`,
    [APP_ROLE],
  );

  const violations: TenancyViolation[] = [];
  const add = (object: string, problem: string, fix: string) => violations.push({ object, problem, fix });
  const checked: string[] = [];

  for (const t of tables) {
    if (t.name in exempt) {
      if (t.any_privilege) {
        add(
          t.name,
          `is exempt from the tenant rules but ${APP_ROLE} has privileges on it`,
          `revoke all on ${t.name} from ${APP_ROLE}, public;`,
        );
      }
      if (!t.rls) add(t.name, "is exempt but row-level security is off", `alter table ${t.name} enable row level security;`);
      continue;
    }
    checked.push(t.name);

    if (!t.has_org) {
      add(
        t.name,
        "has no org_id column",
        `Add "org_id uuid not null references orgs(id)". A table with no tenant data must be added to TENANCY_EXEMPT in packages/postgres/src/tenancy.ts, with review.`,
      );
    } else if (!t.org_uuid || !t.org_not_null) {
      add(t.name, "org_id must be uuid not null", `alter table ${t.name} alter column org_id type uuid, alter column org_id set not null;`);
    }
    if (!t.rls) add(t.name, "row-level security is off", `alter table ${t.name} enable row level security;`);
    if (!t.forced)
      add(t.name, "row-level security is not forced, so the table owner bypasses it", `alter table ${t.name} force row level security;`);
    if (t.can_delete)
      add(t.name, `${APP_ROLE} can DELETE or TRUNCATE it (I1)`, `revoke delete, truncate on ${t.name} from ${APP_ROLE}, public;`);

    const mine = policies.filter((p) => p.table_name === t.name);
    const [only] = mine;
    if (!only) {
      add(t.name, `has no permissive policy for ${APP_ROLE}, so the tenant rule is not stated`, POLICY_SQL(t.name));
    } else if (mine.length > 1) {
      add(
        t.name,
        `has ${mine.length} permissive policies (${mine.map((p) => p.policy).join(", ")}); permissive policies are OR-ed, so any extra one widens access`,
        `Keep only org_isolation. Express further limits "as restrictive".`,
      );
    } else if (
      only.cmd !== "*" ||
      squash(only.using_expr) !== squash(EXPECTED_PREDICATE) ||
      squash(only.check_expr) !== squash(EXPECTED_PREDICATE)
    ) {
      add(
        t.name,
        `policy ${only.policy} is "for ${only.cmd === "*" ? "all" : only.cmd} using ${only.using_expr ?? "-"} with check ${only.check_expr ?? "-"}"`,
        `drop policy ${only.policy} on ${t.name}; ${POLICY_SQL(t.name)}`,
      );
    }
  }

  for (const k of projectKeys) {
    if (k.keyed || k.name in PROJECT_KEY_EXEMPT || k.name in exempt) continue;
    add(
      k.name,
      "has a project_id that does not reference projects (id, org_id) with its org_id, so a row could name another organization's project",
      `alter table ${k.name} add constraint ${k.name.split(".").pop()}_project_org_fkey foreign key (project_id, org_id) references projects (id, org_id);`,
    );
  }
  for (const name of Object.keys(PROJECT_KEY_EXEMPT)) {
    if (!projectKeys.some((k) => k.name === name)) {
      add(
        name,
        "is listed in PROJECT_KEY_EXEMPT but has no project_id",
        "Remove the stale exemption from packages/postgres/src/tenancy.ts.",
      );
    }
  }
  for (const name of Object.keys(exempt)) {
    if (!tables.some((t) => t.name === name)) {
      add(
        name,
        "is listed in TENANCY_EXEMPT but no such table exists",
        "Remove the stale exemption from packages/postgres/src/tenancy.ts.",
      );
    }
  }
  for (const v of views) {
    add(
      v.name,
      `${v.kind === "m" ? "materialized view" : "view"} is readable by ${APP_ROLE} and runs with its owner's rights, skipping row-level security`,
      v.kind === "m" ? `revoke select on ${v.name} from ${APP_ROLE}, public;` : `alter view ${v.name} set (security_invoker = true);`,
    );
  }
  for (const f of definers) {
    add(
      f.name,
      `is SECURITY DEFINER and executable by ${APP_ROLE}, so it runs with its owner's rights`,
      `alter function ${f.name} security invoker; or revoke execute on function ${f.name} from ${APP_ROLE}, public;`,
    );
  }

  return { violations, tables: checked };
}

/** One entry per violation, for CI output. */
export function formatTenancyViolations(violations: readonly TenancyViolation[]): string {
  return violations.map((v) => `${v.object}: ${v.problem}.\n    fix: ${v.fix}`).join("\n");
}
