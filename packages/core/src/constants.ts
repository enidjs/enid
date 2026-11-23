/**
 * Every externally visible name in one place (BUILD_PLAN M0-2, open item O1).
 *
 * O1: pending. Done: the npm organization `enidjs` (scope @enidjs; `enid` belongs to another
 * account), 2026-11-23. Still to do: the GitHub organization (`enidjs`, repository
 * enidjs/enid), the domain, and the trademark search. The publish check refuses while the
 * line above says pending; when all are done, change it to "O1: closed" (RELEASING.md).
 *
 * Renaming must be one commit: change it here, then run `pnpm test`, which fails on any
 * file that still disagrees (package manifests and SQL migrations cannot import this file,
 * so tests check them against it).
 */
export const NAMES = {
  /** Human-facing framework name. */
  product: "Enid",
  /** npm scope for every published package. */
  packageScope: "@enidjs",
  /** The CLI binary. */
  cli: "enid",
  /** The project generator. */
  createApp: "create-enid-app",
  /** URL prefix the host adapter mounts every framework route under. */
  routePrefix: "/_enid",
  /** Postgres schema holding framework functions. */
  dbSchema: "enid",
  /** Least-privilege role the application connects as. */
  dbAppRole: "enid_app",
  /** Per-transaction setting that carries the tenant for row-level security. */
  dbTenantSetting: "enid.org_id",
  /** Config file at the root of an app. */
  configFile: "enid.config.ts",
} as const;

export type Names = typeof NAMES;

/** Package name inside the scope, e.g. pkg("core") === "@enidjs/core". */
export const pkg = (name: string): string => `${NAMES.packageScope}/${name}`;

/** Framework route under the prefix, e.g. route("tick") === "/_enid/tick". */
export const route = (path: string): string => `${NAMES.routePrefix}/${path.replace(/^\/+/, "")}`;
