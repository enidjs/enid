/**
 * `enid-postgres setup` (BUILD_PLAN M3-14): sets up a production database before the app starts.
 *
 *   ENID_DATABASE_ADMIN_URL  the admin (migration) login, used for this step only
 *   ENID_DATABASE_URL        the app's own login, e.g. postgres://enid_web:<password>@db:5432/enid,
 *                            the same URL the app connects with; its user is created or updated
 *   ENID_ORG_ID              the organization's id (a UUID chosen once)
 *   ENID_PROJECT_ID          the project's id (a UUID chosen once)
 *
 * Applies the migrations, makes the app's login a member of enid_app with nothing more, and
 * ensures the organization and project exist (provision.ts). Idempotent: run it on every start.
 * Exit codes: 0 done, 1 the database refused, 2 something to set first.
 */
import { provisionDatabase, ProvisionError, type ProvisionOptions } from "./provision";

/** What setup reads from the environment; throws a ProvisionError naming what to set. */
export function setupFromEnv(env: Record<string, string | undefined>): { admin: string; options: ProvisionOptions } {
  const need = (name: string, how: string) => {
    const v = env[name]?.trim();
    if (!v) throw new ProvisionError(`${name} is not set. ${how}`);
    return v;
  };
  const admin = need("ENID_DATABASE_ADMIN_URL", "Set it to the admin (migration) login, used for setup only.");
  const appUrl = need("ENID_DATABASE_URL", "Set it to the app's own login, e.g. postgres://enid_web:<password>@db:5432/enid.");
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    throw new ProvisionError("ENID_DATABASE_URL is not a URL. Use postgres://<user>:<password>@<host>:5432/<database>.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    throw new ProvisionError("ENID_DATABASE_URL must be a postgres:// URL.");
  if (!url.username || !url.password)
    throw new ProvisionError("ENID_DATABASE_URL needs the app's login and password: postgres://<user>:<password>@<host>:5432/<database>.");
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw new ProvisionError(
        "ENID_DATABASE_URL has a malformed %-escape in its login or password. Encode the password with encodeURIComponent, or use one of letters and digits.",
      );
    }
  };
  return {
    admin,
    options: {
      appUser: decode(url.username),
      appPassword: decode(url.password),
      orgId: need("ENID_ORG_ID", "Set it to a UUID chosen once (uuidgen), and keep it."),
      projectId: need("ENID_PROJECT_ID", "Set it to a UUID chosen once (uuidgen), and keep it."),
    },
  };
}

export async function main(env: Record<string, string | undefined>, out: (l: string) => void, err: (l: string) => void): Promise<number> {
  let setup;
  try {
    setup = setupFromEnv(env);
  } catch (e) {
    err((e as Error).message);
    return 2;
  }
  try {
    const r = await provisionDatabase(setup.admin, setup.options);
    out(
      `Database ready: ${r.migrated.length ? `applied ${r.migrated.join(", ")}` : "no migrations to apply"}; login ${setup.options.appUser}; organization ${r.orgId}; project ${r.projectId}.`,
    );
    return 0;
  } catch (e) {
    err(e instanceof ProvisionError ? e.message : `The database refused the setup: ${(e as Error).message}`);
    return e instanceof ProvisionError ? 2 : 1;
  }
}
