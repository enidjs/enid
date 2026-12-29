/**
 * The driver interfaces (hosting design, "The pieces"). The control plane reaches machines only
 * through these, so a provider can change without the platform changing. Every implementation
 * parses its input with the schemas in schemas.ts, is idempotent (a step that failed can be run
 * again), and throws HostingError with a fix instruction.
 */
import type { ConnectionConfig } from "@enidjs/postgres";
import type {
  AppRoute,
  Backup,
  DatabaseLock,
  DomainStatus,
  LogsOptions,
  RestoreResult,
  SiteChange,
  SiteDatabase,
  DatabaseSpec,
  SiteHandle,
  SiteId,
  SiteSpec,
  SiteStatus,
  Upstream,
} from "./schemas";

export interface ComputeDriver {
  /** The site's machine, its secrets, and its platform hostname. Running it again for the same spec changes nothing. */
  createSite(site: SiteSpec): Promise<SiteHandle>;
  /** A new release, or new settings, secrets, or resources. */
  updateSite(id: SiteId, change: SiteChange): Promise<void>;
  /** Stops the site; its hostnames answer "paused". Its secrets and data are kept. */
  suspendSite(id: SiteId): Promise<void>;
  resumeSite(id: SiteId): Promise<void>;
  /** Removes its routing, machine, secrets, and user. Deleting a site that is gone does nothing. */
  deleteSite(id: SiteId): Promise<void>;
  /** Approves a custom hostname for the site: its certificate is requested on the first visit. */
  addDomain(id: SiteId, hostname: string): Promise<DomainStatus>;
  /**
   * Stops routing a custom hostname to the site and takes it off the certificate ask list, so
   * another site can add it. Removing a hostname the site does not hold, or from a site that is
   * gone, does nothing. A site's platform hostname is removed only with the site.
   */
  removeDomain(id: SiteId, hostname: string): Promise<void>;
  domainStatus(id: SiteId, hostname: string): Promise<DomainStatus>;
  status(id: SiteId): Promise<SiteStatus>;
  /** The newest log lines, with every one of the site's secret values replaced by [secret]. */
  logs(id: SiteId, options?: LogsOptions): Promise<string[]>;
  /**
   * Stops the site's agents from outside the site: its tick container is stopped and stays stopped
   * (a restart, an update, or a resume does not start it) until startAgents. status reports it.
   */
  stopAgents(id: SiteId): Promise<void>;
  startAgents(id: SiteId): Promise<void>;
}

/**
 * The platform's own way in to apps that run elsewhere on a private network: the only one they
 * have. Hostnames, certificates, the paused page, and which version is live are all decided here,
 * so visitors and owners meet the platform and nothing behind it.
 */
export interface FrontDoor {
  /** Serves the app as this says, replacing what was served for it. Running it again changes nothing. */
  route(route: AppRoute): Promise<void>;
  /** Stops serving the app and approving its hostnames. One that is not there is a no-op. */
  unroute(id: SiteId): Promise<void>;
  /** The HTTP status an app answers at this address, asked from the front door itself. Null: no answer. */
  probe(upstream: Upstream, path: string): Promise<number | null>;
  /** Whether the hostname's DNS leads here and its certificate is issued. The app must hold it. */
  domainStatus(id: SiteId, hostname: string): Promise<DomainStatus>;
}

export interface DatabaseDriver {
  /**
   * The site's own database and login, then provisionDatabase (migrations, the login, the
   * organization and project) with an admin connection that exists only while it runs. Running it
   * again provisions again: a new release's migrations, or a new password for the login.
   */
  createDatabase(spec: DatabaseSpec): Promise<SiteDatabase>;
  /** Removes the database, every copy kept by a restore, the login, and the owner role. */
  deleteDatabase(id: SiteId): Promise<void>;
  /** Restores the newest backup at or before `at`, keeping the database it replaces. */
  restore(id: SiteId, at: Date): Promise<RestoreResult>;
  /**
   * Freezes the site's database from outside the site: its login keeps connecting and reading, and
   * PostgreSQL refuses every write. It stays frozen through provisioning again, until unfreeze.
   */
  freezeDatabase(id: SiteId): Promise<DatabaseLock>;
  unfreezeDatabase(id: SiteId): Promise<DatabaseLock>;
  /** What the catalog says: whether the login is frozen, and whether it can write anywhere. */
  databaseLock(id: SiteId): Promise<DatabaseLock>;
}

/** Where the database to restore into is: a new, empty database, reached with the platform's admin login. */
export interface RestoreTarget {
  database: string;
  /** The admin connection to that database. Held by the control plane only. */
  connection: ConnectionConfig;
  /** The role the restored objects must belong to (SET ROLE, or pg_restore --role). */
  owner: string;
}

/** The backups a restore reads (the nightly dumps and the write-ahead log are A5.1's work). */
export interface BackupSource {
  /** The newest backup of the site's database taken at or before `at`, if any. */
  latest(id: SiteId, at: Date): Promise<Backup | undefined>;
  /** Loads the backup into the target, as the target's owner. */
  load(backup: Backup, target: RestoreTarget): Promise<void>;
}
