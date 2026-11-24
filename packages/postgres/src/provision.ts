/**
 * Setting up a production database (BUILD_PLAN M3-14): one idempotent step, run with the admin
 * (migration) connection before the app starts, so the running app holds only its own login.
 *
 * 1. Applies pending migrations (migrateDatabase).
 * 2. Creates or updates the application's login: a member of enid_app, with LOGIN and nothing
 *    more (no superuser, CREATEROLE, CREATEDB, or BYPASSRLS), and the password given. Running it
 *    again sets the password again, so rotating it is running it with the new one.
 * 3. Ensures the organization and the project exist, with the ids given. The app is configured
 *    with those ids (ENID_ORG_ID, ENID_PROJECT_ID): under row-level security it cannot look an
 *    organization up by name. A project never moves to another organization.
 *
 * Names and ids are checked before anything runs. The password never reaches the server in plain
 * text: it is sent as a SCRAM-SHA-256 verifier computed here, so a failed statement cannot log it.
 * A login that already exists is inspected first and refused, untouched, if it has anything more
 * than the app may have (a role attribute beyond LOGIN, another membership, or objects it owns);
 * otherwise only its password is set, which a non-superuser admin (managed PostgreSQL) may do.
 * Concurrent setups (several replicas starting at once) take turns on an advisory lock.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { NAMES } from "@enidjs/core";
import { migrateDatabase, withAdmin, type AdminTx, type ConnectionConfig } from "./connect";
import type { MigrateResult } from "./migrate";

export class ProvisionError extends Error {
  override name = "ProvisionError";
}

export interface ProvisionOptions {
  /** The application's login name, e.g. enid_web: lowercase letters, digits, and _. */
  appUser: string;
  /** Its password: 24 to 128 printable ASCII characters (openssl rand -base64 32). */
  appPassword: string;
  /** The organization's id (a UUID the deployment chooses once). */
  orgId: string;
  /** The project's id (a UUID the deployment chooses once). */
  projectId: string;
  orgName?: string;
  projectName?: string;
  /** The project's slug in its organization. Default "site". */
  projectSlug?: string;
}

export interface ProvisionResult {
  /** Migrations applied by this run. */
  migrated: MigrateResult["applied"];
  orgId: string;
  projectId: string;
}

const APP_ROLE = NAMES.dbAppRole;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGIN = /^[a-z_][a-z0-9_]{2,62}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

function check(o: ProvisionOptions): void {
  if (!LOGIN.test(o.appUser))
    throw new ProvisionError(
      `The app's login "${o.appUser}" is not valid. Use 3 to 63 lowercase letters, digits, and _, starting with a letter or _.`,
    );
  if (o.appUser === APP_ROLE || o.appUser === "postgres" || o.appUser.startsWith("pg_"))
    throw new ProvisionError(`"${o.appUser}" is not a name Enid creates a login under. Pick another, e.g. enid_web.`);
  // Printable ASCII only: the verifier below is then exactly what PostgreSQL derives (no SASLprep).
  if (typeof o.appPassword !== "string" || !/^[\x21-\x7e]{24,128}$/.test(o.appPassword))
    throw new ProvisionError(
      "The app's password must be 24 to 128 printable ASCII characters, no spaces. Make one with openssl rand -base64 32.",
    );
  for (const [what, id] of [
    ["organization", o.orgId],
    ["project", o.projectId],
  ] as const)
    if (!UUID.test(id)) throw new ProvisionError(`The ${what} id "${id}" is not a UUID. Make one with uuidgen, once, and keep it.`);
  if (o.projectSlug !== undefined && !SLUG.test(o.projectSlug))
    throw new ProvisionError(`The project slug "${o.projectSlug}" is not valid. Use lowercase letters, digits, and dashes.`);
}

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for a password (RFC 5802, RFC 7677; 4096
 * iterations, as PostgreSQL uses): "SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>".
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** What an existing login has beyond what the app may have; empty when only its password needs setting. */
async function extraRights(tx: AdminTx, name: string): Promise<string[]> {
  const r = (
    await tx.query<Record<string, boolean>>(
      `select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolcanlogin from pg_roles where rolname = $1`,
      [name],
    )
  ).rows[0];
  if (!r) return [];
  const out: string[] = [];
  if (r.rolsuper) out.push("it is a superuser");
  if (r.rolcreaterole) out.push("it has CREATEROLE");
  if (r.rolcreatedb) out.push("it has CREATEDB");
  if (r.rolbypassrls) out.push("it has BYPASSRLS");
  if (r.rolreplication) out.push("it has REPLICATION");
  if (!r.rolcanlogin) out.push("it cannot log in");
  const memberships = (
    await tx.query<{ role: string }>(
      `select g.rolname as role from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member where u.rolname = $1`,
      [name],
    )
  ).rows
    .map((x) => x.role)
    .filter((role) => role !== APP_ROLE);
  if (memberships.length) out.push(`it is a member of ${memberships.join(", ")}`);
  const owns = (
    await tx.query<{ owns: boolean }>(
      `select exists (select 1 from pg_class c join pg_roles u on u.oid = c.relowner where u.rolname = $1)
           or exists (select 1 from pg_namespace n join pg_roles u on u.oid = n.nspowner where u.rolname = $1)
           or exists (select 1 from pg_proc p join pg_roles u on u.oid = p.proowner where u.rolname = $1)
           or exists (select 1 from pg_database d join pg_roles u on u.oid = d.datdba where u.rolname = $1) as owns`,
      [name],
    )
  ).rows[0]?.owns;
  if (owns) out.push("it owns database objects");
  return out;
}

export async function provisionDatabase(admin: ConnectionConfig, options: ProvisionOptions): Promise<ProvisionResult> {
  check(options);
  const migrated = await migrateDatabase(admin);
  return withAdmin(admin, async (tx) => {
    // One setup at a time: replicas that start together take turns, and the second finds it done.
    await tx.query("select pg_advisory_xact_lock(hashtext('enid.provision'))");
    const self = (await tx.query<{ name: string }>("select session_user as name")).rows[0]?.name;
    if (self === options.appUser)
      throw new ProvisionError(`"${options.appUser}" is the admin login running this setup. Give the app a login of its own.`);
    const login = tx.identifier(options.appUser);
    const verifier = tx.literal(scramVerifier(options.appPassword));
    const exists = (await tx.query("select 1 from pg_roles where rolname = $1", [options.appUser])).rowCount === 1;
    if (exists) {
      const extra = await extraRights(tx, options.appUser);
      if (extra.length)
        throw new ProvisionError(
          `The login "${options.appUser}" already exists with more than the app may have: ${extra.join("; ")}. It was left as it is. Give the app a login of its own (a new name in ENID_DATABASE_URL).`,
        );
      await tx.query(`alter role ${login} password ${verifier}`);
    } else {
      await tx.query(`create role ${login} login nosuperuser nocreatedb nocreaterole nobypassrls noreplication password ${verifier}`);
    }
    await tx.query(`grant ${tx.identifier(APP_ROLE)} to ${login}`);

    // Row-level security applies to a non-superuser admin too: act as the organization.
    await tx.query("select set_config($1, $2, true)", [NAMES.dbTenantSetting, options.orgId.toLowerCase()]);
    await tx.query(`insert into orgs (id, name) values ($1, $2) on conflict (id) do nothing`, [
      options.orgId,
      options.orgName ?? "Default",
    ]);
    const owner = (await tx.query<{ org_id: string }>("select org_id::text from projects where id = $1", [options.projectId])).rows[0];
    if (owner && owner.org_id.toLowerCase() !== options.orgId.toLowerCase())
      throw new ProvisionError(
        `Project ${options.projectId} belongs to another organization. Use that organization's id, or a new project id.`,
      );
    if (!owner)
      await tx
        .query(`insert into projects (id, org_id, slug, name) values ($1, $2, $3, $4)`, [
          options.projectId,
          options.orgId,
          options.projectSlug ?? "site",
          options.projectName ?? "Website",
        ])
        .catch((e: { code?: string }) => {
          // A project another organization holds is hidden by row-level security from a non-superuser admin.
          if (e.code === "23505")
            throw new ProvisionError(
              `Project ${options.projectId}, or the slug "${options.projectSlug ?? "site"}" in this organization, is already taken. Use a new project id, or another slug.`,
            );
          throw e;
        });
    return { migrated: migrated.applied, orgId: options.orgId, projectId: options.projectId };
  });
}
