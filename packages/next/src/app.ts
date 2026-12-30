/**
 * createEnidApp (BUILD_PLAN M2-2): the whole framework wired in one call, the way `enid init`
 * and create-enid-app set an app up:
 *
 *   // enid/site.ts
 *   import { createEnidApp } from "@enidjs/next";
 *   import { conventions } from "../enid.gen";
 *   export const enid = createEnidApp({ conventions });
 *
 * It builds the registry (primitives and the app's components/), the action runner (actions/),
 * the host manifest (agents/), operator tokens, the change-set, version, graph, and freeze
 * services, and the site handlers, all sharing one storage and one policy.
 *
 * In development it needs nothing else: storage defaults to the dev store, saved to
 * .enid/dev-store.json, and auth to devAuth (owner, editor, viewer; sign in at /_enid/dev-sign-in,
 * which sets the enid_dev_user cookie, or mint a token with `enid token --dev-user owner`). Both refuse to run
 * in production: pass storage (postgresAdapter) and your AuthAdapter there. With `visitors` set,
 * the app's own customers also sign in during development, with Enid Auth (devWithVisitors).
 */
import { basename, dirname, join, resolve } from "node:path";
import {
  createRegistry,
  SiteSeo,
  pricesProblems,
  siteDomain,
  type BudgetStore,
  type ActionMetricsStore,
  type MaintenanceStore,
  type MonitorStore,
  type ReportSources,
  type ReportStore,
  type VisitStore,
  type CostLedger,
  type Prices,
  type DraftStore,
  type BlobStore,
  type TaskRunStore,
  type NewRecord,
  type OutboxStore,
  type RecordStore,
  type StoredRecord,
  type AuthAdapter,
  type ChangeSetStore,
  type CodeChanges,
  type Conventions,
  type GraphScanner,
  type Id,
  type JsonObject,
  NodeType,
  type PolicyContextProvider,
  type ProjectControl,
  type StorageAdapter,
  type AgentSignInStore,
  type TokenStore,
  type VersionHistory,
  type VersionId,
  type AgentManifest,
  type AgentSwitch,
  type RunStore,
  DIGEST_JOB,
  URGENT_JOB,
  type DigestStore,
  type ChangeSetRecord,
  type UrgentNotice,
  type AutonomyStore,
  type WatchStore,
  type MemoryStore,
  type Rejection,
  type BackendOperationStore,
  type Connector,
  entryCovered,
  sharedActionId,
} from "@enidjs/core";
import { PRIMITIVES, type EmbedProvider, type SitePolicy } from "@enidjs/react";
import {
  ephemeralKeys,
  formService,
  KeyError,
  memoryDrafts,
  outboxWorker,
  recordsService,
  appRecordsService,
  appRecordActions,
  recordActionAccess,
  uploadService,
  executor as makeExecutor,
  scheduleProblems,
  type ScheduledTask,
  sealedDrafts,
  staticKeys,
  type DeliveryHandler,
  APP_CALLER,
  BudgetStoppedError,
  egressGuard,
  egressProblems,
  envSecretBroker,
  noEgress,
  LinkError,
  type EgressGuardDeps,
  secretProblems,
  type SecretDeclaration,
  budgetService,
  type Meter,
  apiMonitor,
  regressionProbe,
  watchProbe,
  watchService,
  WATCH_ACTOR,
  maintenanceService,
  monitorService,
  seoScanner,
  reportService,
  weeklyReporter,
  frontDoor as makeFrontDoor,
  OWNER_PRINCIPAL,
  ownerSignIn,
  ownerTokenAuth,
  ROLE_CAPABILITIES,
  unavailableRecords,
  type KeyProvider,
  SITE_TYPED_READS,
  actionRunner,
  agentSiteActions,
  availabilityAction,
  referralAction,
  sharing,
  passOnDelivery,
  PASS_ON_JOB,
  type AvailabilityConfig,
  type ReferralsConfig,
  type SharedActionDeps,
  changeSetService,
  devAuth,
  devModeOn,
  type DevUser,
  devStore,
  freezeService,
  graphService,
  memoryIdempotencyStore,
  agentSwitchService,
  agentListService,
  frameworkReads,
  agentEvents,
  memoryActions,
  memoryLearning,
  memoryService,
  meter,
  tokenScoped,
  tokenService,
  versionService,
  type Environment,
  digestReader,
  digestService,
  needsService,
  connectorOperations,
  memoryBackendOperations,
  type ConnectorOperations,
  agentSignIn,
  type EgressCaller,
  type Resolve,
  type Transport,
} from "@enidjs/server";
import {
  API_MAINTENANCE,
  BUILTIN_AGENTS,
  SEO_MANAGER,
  SEO_MANAGER_REFS,
  SITE_MANAGER,
  apiMaintenance,
  seoManager,
  siteManagerAsk,
} from "@enidjs/agents/builtin";
import {
  AgentInstall,
  agentRunner,
  classAutonomy,
  modelReview,
  searchFixes,
  REVIEW_SCOPE,
  installContext,
  runPolicy,
  type AgentRunner,
  type InstallSource,
  type ModelTransport,
  type ModelsConfig,
  resolveModels,
  type ResolvedModels,
} from "@enidjs/agents";
import { nodeResolve, nodeTransport } from "./egress";
import { buildModelGateway, MODEL_KEY_ENV, registerAgentRunner, registerModelGateway } from "./models";
import { devIdentityFile, snapshotFile } from "./dev-file";
import { pageProbe } from "./probe";
import { buildingWithNext, clientAddressReader, trustedProxiesFromEnv } from "./client-address";
import { createEnidSite } from "./site";
import { appLinks } from "./links";
import { recordsSecrets } from "./records-secrets";
import { appSiteKeys } from "./site-keys";
import { checkedHost, enidAuth as makeEnidAuth, type EnidAuth, type HostSignIn, type Mailer } from "@enidjs/auth";
import { afterResponse } from "./after-response";
import { notifyAddresses, ownerMail } from "./needs-page";
import type { IdentityStore } from "@enidjs/identity";
import type { PageTemplate } from "./editor";

/** Storage that serves every part of the app: the Postgres adapter and the dev store both do. */
export type AppStorage = StorageAdapter & ChangeSetStore & VersionHistory & GraphScanner & ProjectControl & TokenStore;
type Bootstrappable = AppStorage & { bootstrap?(projectId: Id): VersionId | Promise<VersionId> };

export interface EnidAppOptions {
  /** The project this deployment serves. Default "site". */
  projectId?: string;
  /** From enid.gen.ts (`enid generate`): the app's components, actions, and agents. */
  conventions?: Conventions;
  /** Default in development: the dev store at .enid/dev-store.json. Required in production. */
  storage?: AppStorage | (() => AppStorage | Promise<AppStorage>);
  /**
   * Who is signed in, and what they may do. Default in production: Enid Auth (passkeys, with the
   * owner enrolled from ENID_OWNER_SECRET), on the PostgreSQL storage. Default in development: devAuth.
   * Pass your own adapter to keep your app's sign-in; Enid Auth's routes are then off.
   */
  auth?: AuthAdapter & PolicyContextProvider;
  /**
   * For a service that hosts this site for its owner: its name, and the address where it signs the
   * owner in and sends them back here. Enid Auth's pages then offer it first. It needs
   * ENID_OWNER_SECRET, which that service holds. Default ENID_HOST_SIGN_IN_NAME and
   * ENID_HOST_SIGN_IN_URL; with neither, the owner signs in here and nowhere else.
   */
  hostSignIn?: HostSignIn;
  /**
   * Enid Auth's mail (sign-in and sign-up links, recovery, invites): your code sends each message.
   * Without one, people sign in with passkeys and recovery codes only. It also sends the owner what
   * needs them (notifyEmail).
   */
  mailer?: Mailer;
  /**
   * Who is told when something needs a person (R2-3): each morning, the list at /_enid/needs, and
   * urgent news at once. It needs a mailer. Default ENID_NOTIFY_EMAIL (several with commas). A
   * delivery of your own for "enid.digest" or "enid.urgent" takes the place of that email.
   */
  notifyEmail?: string | readonly string[];
  /**
   * Enid Auth for the app's own customers: whether they may sign up by email (off by default).
   * In development (enid dev) setting it also turns on their sign-in beside devAuth: visitors sign
   * up with an emailed link (printed in the terminal when there is no mailer) and add a passkey,
   * while the people who run the site keep devAuth. Their accounts live in the process's memory.
   */
  visitors?: { signUp?: boolean };
  /** This deployment's address, the audience of its operator tokens. Default ENID_RESOURCE, else http://localhost:$PORT. */
  resource?: string;
  /** Rendering policy: allowed image hosts. */
  policy?: SitePolicy;
  /**
   * Video players embed@1 may use (M3-14): "youtube" (youtube-nocookie.com) and "vimeo". Pass the
   * same list to enidProxy, which opens frame-src to exactly those players. Default none.
   */
  embeds?: readonly EmbedProvider[];
  /**
   * Starting points the site editor (/_enid/edit) offers for a new page, besides a blank page and
   * copies of existing pages: each one's main-slot instances, e.g. a starter's page templates.
   */
  pageTemplates?: readonly PageTemplate[];
  /**
   * The first content of a new project (M3-14), published in place of the welcome page as one change
   * set, e.g. starterGraph() from @enidjs/starter-marketing. A graph that does not validate stops
   * the app with its findings.
   */
  initialGraph?: () => Record<Id, { type: NodeType; data: JsonObject }>;
  env?: Environment;
  /** On a project with nothing published yet, publish a welcome page at "/" (or initialGraph). Default true. */
  seed?: boolean;
  /** Where the dev store is saved. Default .enid/dev-store.json under the working directory. */
  devStoreFile?: string;
  /**
   * The key that seals personal fields and form drafts (T-15). Default: ENID_RECORDS_KEY (32
   * random bytes in base64), with retired keys in ENID_RECORDS_OLD_KEYS (comma-separated) so
   * older records still open. With the dev store and no key, a key that lives in this process.
   */
  keys?: KeyProvider;
  /**
   * Delivery handlers by job kind (M3-3): each record stored in one of the collections gets a job
   * of that kind, written with it, and delivered at least once by the outbox worker, right after
   * the submission. Pass the job id on as an idempotency key. See Forms in the docs.
   */
  deliveries?: Readonly<Record<string, { collections: readonly string[]; deliver: DeliveryHandler }>>;
  /**
   * The site's time zone (IANA, e.g. "Europe/London"; default UTC, M4-5). The daily digest goes out
   * at 08:00 here. It is emailed (notifyEmail), or delivered your own way with
   * deliveries: { "enid.digest": { collections: [], deliver: webhook(...) } }, and urgent notices
   * with "enid.urgent"; with neither the digest is only stored, and /_enid/needs says so.
   */
  timeZone?: string;
  /**
   * The post-publish watch (M4-6) follows every agent's publish, and rolls it back on a breach.
   * Set true to watch people's publishes too: they are never rolled back, and you are told of a
   * breach at once (an enid.urgent notice). Default false.
   */
  watchPeople?: boolean;
  /**
   * How long one tick may keep starting agent runs, in milliseconds (default 45 seconds). A run
   * that is still going when the slice ends is checkpointed and resumed on the next tick, so a
   * tick never holds the web process for minutes.
   */
  agentSliceMs?: number;
  /**
   * Site-wide SEO (M3-7): siteName, titleTemplate ("%s | Acme"), defaultDescription, logo, image,
   * and organization (Organization or LocalBusiness). Pages add their own under "seo". See SEO in the docs.
   */
  seo?: SiteSeo;
  /**
   * Scheduled tasks (M3-8), by name: { cron: "0 9 * * 1", run: async ({ slot, signal }) => ... }.
   * They run on POST /_enid/tick (cron or enid worker, with ENID_TICK_SECRET), and in
   * development in this process every 30 seconds. See Scheduled work in the docs.
   */
  schedules?: Readonly<Record<string, ScheduledTask>>;
  /** Run due work in this process (the inline executor). Default: on in development, off in production. */
  inline?: boolean;
  /**
   * Let people connect AI agents by giving them this site's address (/_enid/mcp): the agent sends
   * the person here to sign in and say what it may do, and everything it changes waits for approval.
   * Default: true. Turned off, it also stops agents that signed in, within 15 minutes: their tokens
   * are no longer renewed. Tokens someone minted go on.
   */
  agentSignIn?: boolean;
  /** @internal For tests: the network an agent's document about itself is read from. Refused in production. */
  documentNetwork?: { resolve: Resolve; transport: Transport };
  /**
   * The visitor's address, for the rate limits (forms, the front door, sign-in, the owner secret).
   * In production, give this or trustedProxies (ENID_TRUSTED_PROXIES): the site refuses to start
   * with neither. The first X-Forwarded-For entry is never used: a client can write anything there.
   */
  clientAddress?: (request: Request) => string;
  /**
   * The number of proxies in front of the site that append to X-Forwarded-For (1 for one proxy,
   * such as Caddy or nginx). The address is read that many entries from the right. Default:
   * ENID_TRUSTED_PROXIES.
   */
  trustedProxies?: number;
  /**
   * @internal For tests: the clock scheduled work runs by (which slots are due). Refused in
   * production. Default: the system clock.
   */
  clock?: () => Date;
  /**
   * @internal For tests: a model transport in place of the provider, so a test can see every call
   * the gateway would make. Refused in production. Default: the Anthropic API when
   * ENID_ANTHROPIC_API_KEY is set, else no models.
   */
  modelTransport?: ModelTransport;
  /**
   * The host's code-change port (M4-13): reads an action's module, and opens a pull request when a
   * person approves an API Maintenance case. It never merges. Without one, code cases wait.
   */
  codeChanges?: CodeChanges;
  /**
   * The site's models (the AI options design): providers, named models, and the model each tier
   * uses, from enid/models.ts (export default defineModels({ providers, models, tiers })). Without
   * it, both tiers use the built-in provider when ENID_ANTHROPIC_API_KEY is set. See Models in the docs.
   */
  models?: ModelsConfig;
  /**
   * Outbound requests (M3-9): the hosts delivery handlers and scheduled tasks may call, through
   * the fetch they are given: "api.example.com", "*.example.com" (subdomains), or
   * "api.example.com:8443". Only https; private and metadata addresses are always refused.
   * Without it, every outbound request is refused. See Outbound requests in the docs.
   */
  egress?: { allow: readonly string[] };
  /**
   * Secrets by id (M3-9): the environment variable that holds each one, and the hosts it may be
   * sent to, which must be on egress.allow. Code names the id, e.g.
   * headers: { authorization: secretHeader("crm", "Bearer {secret}") }; it never sees the value.
   */
  secrets?: Readonly<Record<string, SecretDeclaration>>;
  /**
   * Prices for what runs use (M3-10), in USD: computeMsUsd (per millisecond of a run),
   * egressGbUsd (per GB through the egress guard), storageGbUsd (per GB uploaded). All 0 by
   * default; quantities are recorded in the cost ledger either way. See Budgets in the docs.
   */
  prices?: Prices;
  /**
   * The front door (M3-13): /llms.txt, every indexed page as /<path>.md, the agent card and AI
   * catalog under /.well-known/, GET /_enid/ask, and the ask tool on the public MCP endpoint. It
   * serves only what the published pages already say. Default on; false turns it off.
   */
  frontDoor?: boolean;
  /**
   * The app's connectors (Track B1), each made by defineConnector. Each host must be on
   * egress.allow, and each secret its signIn names must be in secrets. Nothing may call one until
   * the owner grants it; an agent's write waits on the approvals page for the owner or an admin,
   * and is sent once. The service is app.connectors. In development, backend operations live in
   * this process; in production, in the database (the Postgres adapter).
   */
  connectors?: readonly Connector[];
  /**
   * Connections with other sites (M4-9). sameOrganization "approve": a request from another site of
   * this organization (the same org in the same database), proven by its key, is approved without
   * asking anyone. Everything else about it is the same: signed, limited to what it names, and
   * ended with one button. Default: every request waits for a person.
   */
  links?: {
    sameOrganization?: "approve";
    /**
     * Lets connected sites pass customers on to you, once you approve each (M4-10): a person's name,
     * how to reach them, and what they want, always with the record of their consent. Each is stored in
     * this collection as a form's submission is. Off by default. The owner can turn it on or off on
     * the Connected sites page, whatever is said here.
     */
    referrals?: ReferralsConfig;
    /**
     * Lets connected sites ask which times are free on a day, once you approve each (M4-10), from a
     * collection that holds one record for each day and time. Times only, never who has the others.
     * Off by default. The owner's switch is above it, as for referrals.
     */
    availability?: AvailabilityConfig;
  };
  /**
   * @internal For tests: how this site reaches other sites, in place of DNS and https. The egress
   * guard still checks every address. Refused in production.
   */
  siteNetwork?: Pick<EgressGuardDeps, "resolve" | "transport">;
}

/** What is missing for the app's connectors to call out: hosts not on egress.allow, secrets not declared. */
export function connectorProblems(
  connectors: readonly Connector[],
  allow: readonly string[],
  secrets: Readonly<Record<string, unknown>>,
): string[] {
  const out: string[] = [];
  for (const c of connectors) {
    // The guard's own matching (case, trailing dot, ports, wildcards).
    const missing = c.hosts.filter((h) => !entryCovered(h, allow));
    if (missing.length)
      out.push(
        `Connector "${c.name}" calls ${missing.join(", ")}, which egress.allow does not list. Add ${missing.map((h) => `"${h}"`).join(", ")} to egress: { allow: [...] }.`,
      );
    const s = c.signIn;
    const ids = !s ? [] : "bearer" in s ? [s.bearer] : "header" in s ? [s.header.secret] : [];
    for (const id of ids)
      if (!Object.hasOwn(secrets, id))
        out.push(
          `Connector "${c.name}" signs in with the secret "${id}", which secrets does not declare. Add secrets: { "${id}": { env: "...", hosts: [${c.hosts.map((h) => `"${h}"`).join(", ")}] } }.`,
        );
  }
  return out;
}

const JOB_KIND = /^[a-z][a-z0-9._-]{0,63}$/;

/** The records key from the environment; a set but malformed key is an error, never ignored. */
function keysFrom(vars: Record<string, string | undefined>, dev: boolean): Promise<KeyProvider | null> {
  const { current, old } = recordsSecrets(vars);
  if (current) return staticKeys([current, ...old]);
  if (old.length)
    return Promise.reject(
      new KeyError("ENID_RECORDS_OLD_KEYS is set without ENID_RECORDS_KEY. Set ENID_RECORDS_KEY to the key new records use."),
    );
  return dev ? sharedDevKeys() : Promise.resolve(null);
}

/**
 * Development's key, one for the whole process. next dev builds an app for its pages and another for
 * its route handlers, over one shared store: with a key each, a page could not open what a form
 * post sealed (the thank-you message, a visitor's own personal fields).
 */
function sharedDevKeys(): Promise<KeyProvider> {
  const g = globalThis as { __enidDevKeys?: Promise<KeyProvider> };
  return (g.__enidDevKeys ??= ephemeralKeys());
}

const env = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const SYSTEM = { type: "system" as const, id: "enid.setup" };
/** After a failed attempt (opening the storage, or the setup), the next waits this long, doubling to RETRY_MAX_MS. */
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** Opening the storage that takes longer than this has failed (a database that never answers). */
const STORAGE_OPEN_TIMEOUT_MS = 15_000;

/** A failure that trying again cannot fix (an initial graph that does not validate): it needs a restart. */
class PermanentFailure extends Error {
  override name = "PermanentFailure";
}
const reported = new WeakSet<object>();

/**
 * A value made by a function that may fail. An attempt is kept while it holds. A failed one is
 * forgotten, and the next call tries again once the backoff has passed (1 s, doubling to 30 s);
 * calls in between fail at once with the last error. A PermanentFailure or KeyError is kept until a
 * restart. Each failure is logged once, with its reason.
 */
function retrying<T>(make: () => Promise<T>, what: string): () => Promise<T> {
  let attempt: Promise<T> | undefined;
  let failure: { at: number; wait: number; error: unknown } | undefined;
  return () => {
    if (attempt) return attempt;
    if (failure && Date.now() - failure.at < failure.wait) return Promise.reject(failure.error);
    const p = make();
    attempt = p;
    p.then(
      () => (failure = undefined),
      (error: unknown) => {
        const permanent = error instanceof PermanentFailure || error instanceof KeyError;
        if (!permanent && attempt === p) attempt = undefined;
        const wait = failure ? Math.min(failure.wait * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
        failure = { at: Date.now(), wait, error };
        if (typeof error === "object" && error !== null) {
          if (reported.has(error)) return;
          reported.add(error);
        }
        const reason = error instanceof Error ? error.message : String(error);
        console.error(
          permanent
            ? `enid: ${what} failed (${reason}). Fix it, then start the app again.`
            : `enid: ${what} failed (${reason}). Trying again in ${wait / 1000} s.`,
        );
      },
    );
    return p;
  };
}

/** p, or a rejection once ms have passed without it settling. */
function within<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    (timer as { unref?: () => void }).unref?.();
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
/** devAuth's people in development: sign in as one at /_enid/dev-sign-in (or with the enid_dev_user cookie). */
const DEV_USERS = [
  { id: "owner", role: "owner", stepUp: true },
  { id: "editor", role: "editor" },
  { id: "viewer", role: "viewer" },
] as const satisfies readonly (DevUser & { role: "owner" | "editor" | "viewer" })[];

/** How long /_enid/health waits for a storage attempt in progress. */
const HEALTH_WAIT_MS = 2000;

/**
 * Development with visitors (Track A3): devAuth for the people who run the site (its cookie and
 * dev tokens), and Enid Auth for visitors only. A staff session from Enid Auth is not accepted
 * here (development has no owner enrollment), and each actor is decided by the half that made it.
 */
function devWithVisitors(
  people: AuthAdapter & PolicyContextProvider,
  enid: () => AuthAdapter & PolicyContextProvider,
): AuthAdapter & PolicyContextProvider {
  return {
    authenticate: async (request) => {
      const person = await people.authenticate(request);
      if (person) return person;
      const visitor = await enid().authenticate(request);
      return visitor?.actor.type === "visitor" ? visitor : null;
    },
    policyContext: (project, actor, classification) =>
      actor.type === "visitor"
        ? enid().policyContext(project, actor, classification)
        : people.policyContext(project, actor, classification),
  };
}

/**
 * Enid Auth's records in development with visitors: a file beside the dev store's snapshot, one per
 * project, shared by every process of next dev (see devIdentityFile), so a visitor stays signed in
 * whichever process serves the next request, and after a restart.
 */
function devIdentityPath(devStoreFile: string, projectId: string): string {
  return join(dirname(devStoreFile), `${basename(devStoreFile, ".json")}.identity.${encodeURIComponent(projectId)}.json`);
}

/**
 * Enid Auth's mail in development with no mailer: printed in the terminal, the only place it goes.
 * The text holds the sign-in link, and the link carries its one-time token: whoever reads the
 * terminal can sign in as that visitor. That is the point in development (there is no mail server)
 * and nowhere else (AGENTS.md rule 10), so it is made only when development with visitors is on,
 * and refuses to print anything if production or a non-development run ever reaches it.
 */
function terminalMailer(): Mailer {
  return {
    send: async ({ to, subject, text }) => {
      const e = env();
      if (e.NODE_ENV === "production" || !devModeOn(e))
        throw new Error(
          "The terminal mailer prints sign-in links and runs only in development (ENID_DEV=1). Pass a mailer to createEnidApp.",
        );
      console.log(`\n[enid] Mail to ${to} (development: not sent): ${subject}\n${text}\n`);
    },
  };
}

/** The hosting service that signs the owner in, from its two settings, or none. One alone is a mistake. */
function hostSignInFrom(e: Record<string, string | undefined>): HostSignIn | undefined {
  const name = e.ENID_HOST_SIGN_IN_NAME?.trim();
  const url = e.ENID_HOST_SIGN_IN_URL?.trim();
  if (!name && !url) return undefined;
  if (!name || !url) throw new Error("Set both ENID_HOST_SIGN_IN_NAME and ENID_HOST_SIGN_IN_URL, or neither.");
  return { name, url };
}

/** What reads an agent's own document while a person connects it: the site itself, with no secret and no grant. */
const AGENT_DOCUMENT_READER: EgressCaller = Object.freeze({
  actor: Object.freeze({ type: "system" as const, id: "system:agent-sign-in" }),
  granted: [],
});

/** A storage object whose methods wait for the real storage; the services can be built at once. */
function lazy(ready: () => Promise<AppStorage>): AppStorage {
  return new Proxy({} as AppStorage, {
    // Not a promise itself: `await storage` must give back the storage, not call a "then" method.
    get: (_t, prop) =>
      prop === "then"
        ? undefined
        : async (...args: unknown[]) => {
            const s = (await ready()) as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>;
            const fn = s[prop];
            if (typeof fn !== "function") throw new Error(`The storage has no ${String(prop)}. Use the Postgres adapter or the dev store.`);
            return fn.apply(s, args);
          },
  });
}

/**
 * One dev store per file per process, so every route bundle and hot reload of a process shares
 * it; and one snapshot file for all of next dev's processes, locked per operation (dev-file.ts),
 * so each process sees the others' changes and none overwrites them.
 */
function sharedDevStore(file: string): Promise<AppStorage> {
  const g = globalThis as { __enidDevStores?: Map<string, Promise<AppStorage>> };
  const all = (g.__enidDevStores ??= new Map());
  let store = all.get(file);
  if (!store) {
    store = devStore({ persistence: snapshotFile(file) });
    all.set(file, store);
  }
  return store;
}

/** Whether anything in this process has opened that file's dev store. */
const devStoreOpened = (file: string): boolean =>
  (globalThis as { __enidDevStores?: Map<string, unknown> }).__enidDevStores?.has(file) ?? false;

const WELCOME: Record<Id, { type: "page" | "route"; data: JsonObject }> = {
  home: {
    type: "page",
    data: {
      title: "Welcome",
      slots: {
        main: [
          {
            id: "hero",
            component: "box@1",
            props: { as: "section" },
            slots: {
              children: [
                { id: "headline", component: "text@1", props: { text: "Welcome to your Enid site", as: "h1" } },
                {
                  id: "next",
                  component: "text@1",
                  props: { text: "Change this page with enid pull and enid push, or ask an agent through MCP." },
                },
              ],
            },
          },
        ],
      },
    } as unknown as JsonObject,
  },
  "route:/": { type: "route", data: { page: "home" } },
};

export function createEnidApp(options: EnidAppOptions = {}) {
  const projectId = options.projectId ?? "site";
  const production = env().NODE_ENV === "production";
  if (production && options.siteNetwork)
    throw new Error("createEnidApp siteNetwork is for tests: in production sites are reached over https. Remove the siteNetwork option.");
  if (production && options.documentNetwork)
    throw new Error("createEnidApp documentNetwork is for tests: in production agents' documents are read from the internet. Remove it.");
  if (production && options.modelTransport)
    throw new Error(
      "createEnidApp modelTransport is for tests: in production the gateway calls the provider. Remove the modelTransport option.",
    );
  if (production && options.clock)
    throw new Error("createEnidApp clock is for tests: scheduled work runs by the system clock in production. Remove the clock option.");
  const schedules = options.schedules ?? {};
  const reserved = Object.keys(schedules).filter((name) => name.startsWith("enid."));
  if (reserved.length)
    throw new Error(
      `createEnidApp schedules: ${reserved.join(", ")} use the enid. prefix, which is the framework's own (enid.monitor, enid.seo, enid.report). Rename them.`,
    );
  const scheduleIssues = scheduleProblems(schedules);
  if (scheduleIssues.length) throw new Error(`createEnidApp schedules: ${scheduleIssues.join(" ")}`);
  const allow = options.egress?.allow ?? [];
  const secretDeclarations = options.secrets ?? {};
  let siteModels: ResolvedModels | undefined;
  if (options.models !== undefined) {
    try {
      siteModels = resolveModels(options.models);
    } catch (e) {
      throw new Error(`createEnidApp ${(e as Error).message}`, { cause: e });
    }
  }
  const egressIssues = [
    ...(options.egress ? egressProblems(options.egress.allow) : []),
    ...secretProblems(secretDeclarations, allow, {
      hosts: siteModels?.providerHosts ?? [],
      keyEnvs: siteModels?.keyEnvs ?? [MODEL_KEY_ENV],
    }),
  ];
  if (egressIssues.length) throw new Error(`createEnidApp egress: ${egressIssues.join(" ")}`);
  const connectorIssues = options.connectors?.length ? connectorProblems(options.connectors, allow, secretDeclarations) : [];
  if (connectorIssues.length) throw new Error(`createEnidApp connectors: ${connectorIssues.join(" ")}`);
  const priceIssues = options.prices === undefined ? [] : pricesProblems(options.prices);
  if (priceIssues.length) throw new Error(`createEnidApp ${priceIssues.join(" ")}`);
  const prices: Prices = { ...(options.prices ?? {}) };
  const tickSecret = env().ENID_TICK_SECRET?.trim() || undefined;
  // The visitor's address (rate limits): checked now, so a production site without it refuses to start.
  const trustedProxies = options.trustedProxies ?? (options.clientAddress ? undefined : trustedProxiesFromEnv(env().ENID_TRUSTED_PROXIES));
  clientAddressReader({ clientAddress: options.clientAddress, trustedProxies }, production);
  if (tickSecret !== undefined && tickSecret.length < 32)
    throw new Error("ENID_TICK_SECRET is shorter than 32 characters. Use a long random value, e.g. openssl rand -base64 32.");
  // The preview cookie's key (N2) comes from ENID_PREVIEW_SECRET only. Never from another credential:
  // a previewer can read their own cookie, and a cookie MACed under (a key derived from) the owner
  // secret would let them guess that secret offline. With none, createEnidSite uses a random key for
  // this process: previews end on restart and do not carry across instances.
  const previewSecret = env().ENID_PREVIEW_SECRET?.trim() || undefined;
  if (previewSecret !== undefined && previewSecret.length < 32)
    throw new Error("ENID_PREVIEW_SECRET is shorter than 32 characters. Use a long random value, e.g. openssl rand -base64 32.");
  const seo = options.seo === undefined ? undefined : SiteSeo.safeParse(options.seo);
  if (seo && !seo.success) {
    const i = seo.error.issues[0];
    throw new Error(`createEnidApp seo.${i?.path.join(".") || "(seo)"}: ${i?.message ?? "not valid"}`);
  }
  const conventions = options.conventions;
  const registry = createRegistry([...PRIMITIVES, ...(conventions?.components ?? [])]);
  const actions = conventions?.actions ?? [];

  // Enid Auth (D9 as amended by I1) in production with no auth of the host's and a secret set: the
  // owner enrolls a passkey from a link the secret mints, and the secret still mints owner tokens
  // for the CLI and the control plane (M3-14).
  const ownerSecret = env().ENID_OWNER_SECRET?.trim() || undefined;
  const hostGiven = options.hostSignIn ?? hostSignInFrom(env());
  const hostSignIn = hostGiven && checkedHost(hostGiven);
  const ownerOnly = production && !options.auth && ownerSecret !== undefined;
  // Development with visitors (Track A3): the app's own customers sign up and sign in with Enid
  // Auth (an emailed link, then a passkey), and the people who run the site keep devAuth. Opt-in
  // with the visitors option, and never in production (devAuth and the dev store refuse it).
  const devVisitors = !production && !options.auth && options.visitors !== undefined && devModeOn(env());
  if (production && (!options.storage || (!options.auth && !ownerOnly))) {
    throw new Error(
      "createEnidApp needs storage and auth in production: pass storage (postgresAdapter), and either set ENID_OWNER_SECRET to sign in with Enid Auth (passkeys) or pass an AuthAdapter backed by your own sign-in. The dev store and devAuth run only in development.",
    );
  }
  // Outside production the dev store and devAuth (where anyone may sign in as the owner with a
  // cookie) are the defaults only in development mode, which is explicit: ENID_DEV=1, set by
  // enid dev. A staging or custom-server deploy without NODE_ENV=production never gets them quietly.
  if (!production && (!options.storage || !options.auth) && !devModeOn(env())) {
    const missing = [!options.storage && "storage", !options.auth && "auth"].filter(Boolean).join(" and ");
    throw new Error(
      `createEnidApp has no ${missing}, and this is not development mode, so it will not fall back to the dev store and devAuth (which lets anyone sign in as the owner). For local development, run the site with enid dev (it sets ENID_DEV=1), or set ENID_DEV=1 yourself. Anywhere else, set NODE_ENV=production and pass storage and auth (or set ENID_OWNER_SECRET for Enid Auth).`,
    );
  }
  // Built on the first request, not at import: next build imports this with a placeholder address
  // (one image serves every site), and Enid Auth refuses any origin but the served one.
  let enid: EnidAuth | undefined;
  let makeEnid: (() => EnidAuth) | undefined;
  const enidOf = (): EnidAuth => {
    if (!enid && makeEnid) enid = makeEnid();
    if (!enid) throw new Error("Enid Auth is not ready yet.");
    return enid;
  };
  const ownerTokens = ownerTokenAuth();
  // Enid Auth needs storage that keeps its records (postgresAdapter's identity()). Other storage keeps
  // the owner-token sign-in alone, as before Enid Auth: no browser session signs in, and the paths are off.
  const enidStorage = (): Promise<boolean> => raw().then((s) => typeof (s as Partial<{ identity: unknown }>).identity === "function");
  // In development with visitors, Enid Auth is always on: its records fall back to a file in .enid/.
  const enidOn = (): Promise<boolean> => (devVisitors ? Promise.resolve(true) : enidStorage());
  const enidDefault: (AuthAdapter & PolicyContextProvider) | undefined = ownerOnly
    ? {
        authenticate: async (request) => ((await enidStorage()) ? enidOf().adapter.authenticate(request) : null),
        stepUpUrl: (request) => enidOf().adapter.stepUpUrl?.(request) ?? null,
        // The principal the secret's owner tokens act as ("owner", never an account's UUID), then Enid Auth's accounts.
        policyContext: (project, actor, classification) =>
          actor.type === OWNER_PRINCIPAL.type && actor.id === OWNER_PRINCIPAL.id
            ? ownerTokens.policyContext(project, actor, classification)
            : enidStorage().then((on) => (on ? enidOf().adapter.policyContext(project, actor, classification) : null)),
      }
    : undefined;
  // devAuth refuses production, so it is made only when it is the sign-in (or half of it).
  const devPeople = () => devAuth({ users: DEV_USERS });
  const auth = options.auth ?? enidDefault ?? (devVisitors ? devWithVisitors(devPeople(), () => enidOf().adapter) : devPeople());
  // Development sign-in (/_enid/dev-sign-in) only where this devAuth is the sign-in, in development
  // mode; the route checks development mode again on every request.
  const devSignIn = !options.auth && !enidDefault && !production && devModeOn(env()) ? { users: DEV_USERS } : undefined;
  // This deployment's public address: tokens are bound to it, and links and sitemaps use it. In
  // production it must be given (refused at start, not guessed); next build loads the app without it.
  const givenResource = options.resource ?? (env().ENID_RESOURCE?.trim() || undefined);
  if (production && !givenResource && !buildingWithNext())
    throw new Error(
      "createEnidApp needs this site's public address in production: set ENID_RESOURCE (or pass resource) to its https origin with no path, e.g. https://www.example.com. Tokens are bound to it, and links and the sitemap use it.",
    );
  const resource = (givenResource ?? `http://localhost:${env().PORT ?? "3000"}`).replace(/\/+$/, "");

  const given = options.storage;
  const devStoreFile = resolve(options.devStoreFile ?? ".enid/dev-store.json");
  const openStorage = (): Promise<AppStorage> =>
    typeof given === "function"
      ? Promise.resolve().then(given) // a factory that throws is a failed attempt like one that rejects
      : given
        ? Promise.resolve(given)
        : sharedDevStore(devStoreFile);
  // The storage, tried again after a failure (see retrying), so a database that was down when the
  // app started, or that never answered, does not leave the app broken until someone restarts it.
  const raw = retrying(
    () => within(openStorage(), STORAGE_OPEN_TIMEOUT_MS, `the storage did not open within ${STORAGE_OPEN_TIMEOUT_MS / 1000} s`),
    "opening the storage",
  );
  const storage = lazy(raw);
  // The setup actor (in-process only: no request authenticates as a system actor) seeds the
  // welcome page through the normal pipeline; everyone else is the host's auth to decide.
  // The watch (M4-6) rolls back as its own in-process system actor, the same way.
  const people: PolicyContextProvider = {
    policyContext: (project, actor, classification) =>
      actor.type === "system" && (actor.id === SYSTEM.id || actor.id === WATCH_ACTOR.id) && !actor.token
        ? Promise.resolve({ actor: { type: "system", id: actor.id }, granted: [] })
        : auth.policyContext(project, actor, classification),
  };
  // Agent runs (M4-2): an install is an agent node of the published version, naming an agent this
  // deployment provides. An agent actor with a run id is decided from its run, its install, and the
  // run's taint, read on every decision (runPolicy); everyone else as before.
  // The built-in agents (M4-3, E15) beside the app's own; none is installed until a person installs it.
  const manifests = new Map([...BUILTIN_AGENTS, ...(conventions?.agents ?? [])].map((a) => [`${a.id}@${a.version}`, a as AgentManifest]));
  const runStore = storage as unknown as RunStore & AgentSwitch;
  const installs: InstallSource = {
    install: async (project, node) => {
      const live = await storage.getPublishedVersion(project, "production");
      const n = live ? await storage.readNode(project, live, node) : null;
      if (!n || n.type !== "agent") return null;
      const parsed = AgentInstall.safeParse(n.data);
      const manifest = parsed.success ? manifests.get(parsed.data.agent) : undefined;
      return parsed.success && manifest ? { install: parsed.data, manifest } : null;
    },
  };
  // Autonomy per change class and the post-publish watch (M4-6), when the storage keeps them.
  const stateOf = async (): Promise<AutonomyStore & WatchStore> => {
    const s = (await raw()) as Partial<AutonomyStore & WatchStore>;
    if (typeof s.stepClassAutonomy !== "function" || typeof s.createWatch !== "function")
      throw new Error("This storage keeps no autonomy levels or watches. Use the Postgres adapter or the dev store.");
    return s as AutonomyStore & WatchStore;
  };
  const autonomyStore: AutonomyStore = {
    getClassAutonomy: async (p, node, cls) => (await stateOf()).getClassAutonomy(p, node, cls),
    listClassAutonomy: async (p, node) => (await stateOf()).listClassAutonomy(p, node),
    stepClassAutonomy: async (p, node, cls, ev, at) => (await stateOf()).stepClassAutonomy(p, node, cls, ev, at),
  };
  const watchStore: WatchStore = {
    createWatch: async (w) => (await stateOf()).createWatch(w),
    getWatch: async (p, id) => (await stateOf()).getWatch(p, id),
    dueWatches: async (p, at, limit) => (await stateOf()).dueWatches(p, at, limit),
    openWatches: async (p, env) => (await stateOf()).openWatches(p, env),
    breachedWatches: async (p, since, limit) => (await stateOf()).breachedWatches(p, since, limit),
    advanceWatch: async (p, id, n, u) => (await stateOf()).advanceWatch(p, id, n, u),
  };
  const policy = tokenScoped(runPolicy(people, { runs: runStore, installs, autonomy: autonomyStore }), storage);
  // Agent memory (M4-15), when the storage keeps it. Only installs with memory on read or write it.
  const memoryOf = async (): Promise<MemoryStore> => {
    const s = (await raw()) as Partial<MemoryStore>;
    if (typeof s.remember !== "function") throw new Error("This storage keeps no agent memory. Use the Postgres adapter or the dev store.");
    return s as MemoryStore;
  };
  const memoryStore: MemoryStore = {
    remember: async (p, m) => (await memoryOf()).remember(p, m),
    recall: async (p, node, q) => (await memoryOf()).recall(p, node, q),
    listMemory: async (p, q) => (await memoryOf()).listMemory(p, q),
    getMemory: async (p, id) => (await memoryOf()).getMemory(p, id),
    editMemory: async (p, id, c) => (await memoryOf()).editMemory(p, id, c),
    forgetMemory: async (p, id) => (await memoryOf()).forgetMemory(p, id),
  };
  // A run's install, read from the published version now: memory follows the install's memory field.
  const installOfRun = async (p: Id, runId: Id) => {
    const run = await runStore.getRun(p, runId);
    const found = run ? await installs.install(p, run.agentNode) : null;
    return run && found ? { agentNode: run.agentNode, install: found.install } : null;
  };
  // Zero-token learning: people's rejections, rollbacks, and kept changes become preferences.
  const learning = memoryLearning({ projectId, memory: memoryStore, installOfRun });
  const audit0 = (e: Parameters<AppStorage["appendAudit"]>[0]) => storage.appendAudit(e);
  const autonomy = classAutonomy({
    store: autonomyStore,
    runs: runStore,
    installs,
    policy,
    audit: audit0,
    ...(options.clock ? { now: options.clock } : {}),
  });
  // The hooks both change-set services share: the watch at publish, demotion on "wrong", the run's cost.
  const changeSetHooks = {
    watch: {
      holds: (...a: Parameters<ReturnType<typeof watchService>["holds"]>) => watch.holds(...a),
      published: async (...a: Parameters<ReturnType<typeof watchService>["published"]>) => {
        try {
          return await watch.published(...a);
        } finally {
          // Installs that subscribe to change.published (M4-15); never the agent whose change it was.
          const [cs, env] = a;
          if (env === "production") {
            const first = cs.ops.find((o) => "nodeId" in o) as { nodeId?: string } | undefined;
            await events.emit("change.published", {
              ...(first?.nodeId ? { subject: first.nodeId } : {}),
              by: cs.actor,
              tainted: cs.tainted === true,
            });
          }
        }
      },
    },
    onRejected: async (cs: ChangeSetRecord, rejection: Rejection) => {
      if (rejection.kind === "wrong") await autonomy.demote(projectId, cs, "rejected_wrong");
      await learning.rejected(cs, rejection);
    },
    runCost: async (p: string, runId: string) => (await runStore.getRun(p, runId))?.costUsd ?? null,
    // Step 4 (M4-4, E5): model review through the gateway, paid from the enid.review budget.
    review: (input: { added: string[]; facts: string[]; published: string[] }) => review.review(input),
  };
  const audit = (e: Parameters<AppStorage["appendAudit"]>[0]) => storage.appendAudit(e);
  /** A customer's email, for staff who may read personal fields (the records service decides). */
  let customerEmail: ((accountId: string) => Promise<string | null>) | undefined;
  if (ownerOnly || devVisitors) {
    // Enid Auth's records live in the app's own PostgreSQL (migration 0022), opened with the storage.
    // In development with visitors, on storage that keeps none (the dev store), in a file beside its snapshot.
    let identity: Promise<IdentityStore> | undefined;
    const identityStore = (): Promise<IdentityStore> => {
      if (identity) return identity;
      const attempt = raw().then((s) => {
        const of = (s as Partial<{ identity(projectId: string): IdentityStore }>).identity;
        if (typeof of !== "function" && devVisitors) return devIdentityFile(devIdentityPath(devStoreFile, projectId));
        if (typeof of !== "function")
          throw new PermanentFailure("Enid Auth needs the PostgreSQL storage (postgresAdapter from @enidjs/postgres).");
        return of.call(s, projectId);
      });
      identity = attempt;
      // A failure is tried again next time; only this attempt is forgotten, never a newer one.
      attempt.catch(() => {
        if (identity === attempt) identity = undefined;
      });
      return attempt;
    };
    const store = new Proxy({} as IdentityStore, {
      get: (_t, prop) =>
        prop === "then"
          ? undefined
          : async (...args: unknown[]) => {
              const s = (await identityStore()) as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>;
              const fn = s[prop];
              if (typeof fn !== "function") throw new Error(`Enid Auth's store has no ${String(prop)}.`);
              return fn.apply(s, args);
            },
    });
    customerEmail = async (id) => (await store.getAccount(id))?.email ?? null;
    const host = new URL(resource);
    makeEnid = () =>
      makeEnidAuth({
        projectId,
        store,
        rp: { id: host.hostname, origins: [host.origin], name: host.hostname },
        siteUrl: host.origin,
        audit,
        roleCapabilities: ROLE_CAPABILITIES,
        // In development with no mailer, the links are printed in the terminal (there is no mail server).
        ...(options.mailer ? { mailer: options.mailer } : devVisitors ? { mailer: terminalMailer() } : {}),
        ...(options.visitors ? { visitors: { signUp: options.visitors.signUp === true } } : {}),
        // No owner enrollment in development: the people who run the site use devAuth there.
        ...(ownerSecret && !devVisitors ? { ownerSecret } : {}),
        // A hosted site's owner signs in where it is hosted (T-65). Both are set by that service, or neither.
        ...(ownerSecret && !devVisitors && hostSignIn ? { host: hostSignIn } : {}),
        // Also with agentSignIn off: agents connected before, or by a minted token, end like the rest.
        endAgents: async (person) => {
          if (typeof ((await raw()) as Partial<AgentSignInStore>).endAgentsOf === "function") await agents.endAll(projectId, person);
        },
        // The email request's lookup and mail run after the response, kept alive on serverless hosts.
        defer: afterResponse,
      });
  }
  const redirectHosts = options.policy?.redirectHosts ?? [];
  // One rendering policy for pages and the monitor: image hosts, redirect hosts, and the embeds allowed.
  const sitePolicy: SitePolicy = { ...(options.policy ?? { imageHosts: [] }), embeds: options.embeds ?? options.policy?.embeds ?? [] };
  // Uploaded files (M3-6) go to the storage when it stores them (the dev store and Postgres do).
  const blobsOf = async (): Promise<BlobStore> => {
    const s = (await raw()) as Partial<BlobStore>;
    if (typeof s.putBlob !== "function") throw new Error("This storage does not store uploads. Use the Postgres adapter or the dev store.");
    return s as BlobStore;
  };
  const blobs: BlobStore = {
    putBlob: async (project, blob) => (await blobsOf()).putBlob(project, blob),
    getBlob: async (project, sha) => (await blobsOf()).getBlob(project, sha),
  };
  const changeSets = changeSetService({
    storage,
    changeSets: storage,
    control: storage,
    policy,
    registry,
    history: storage,
    redirectHosts,
    embeds: sitePolicy.embeds ?? [],
    blobs,
    // Testimonials (M3-14) cite records; read through the records store, declared below.
    records: { getRecord: (project, id) => records.getRecord(project, id) },
    ...changeSetHooks,
  });
  const provides = {
    actions: actions.map((a) => a.id),
    agents: [...new Set([...BUILTIN_AGENTS.map((a) => `${a.id}@${a.version}`), ...(conventions?.provides.agents ?? [])])].sort(),
  };

  // The records key (T-15): read once; a malformed one fails every request through `ready`.
  const keysReady = options.keys ? Promise.resolve(options.keys) : keysFrom(env(), !options.storage && !production);
  keysReady.catch(() => undefined);

  /** First use: create the project's first version if needed, then the welcome page. */
  // One setup per storage and project in this process: in development each route bundle builds
  // its own app over the one shared dev store, and all of them must wait for the same seeding,
  // or a page could be served after the bootstrap and before the welcome page is published.
  const setups = ((globalThis as { __enidSetups?: WeakMap<object, Map<string, Promise<void>>> }).__enidSetups ??= new WeakMap());
  const setupOnce = (s: AppStorage, run: () => Promise<void>) => {
    let perProject = setups.get(s);
    if (!perProject) setups.set(s, (perProject = new Map()));
    let p = perProject.get(projectId);
    if (!p) {
      const mine = perProject;
      p = run();
      perProject.set(projectId, p);
      p.catch(() => mine.delete(projectId)); // a failed setup is tried again by the next request
    }
    return p;
  };
  /**
   * The storage, set up: what every page and handler waits for. The whole of it is one attempt
   * under the same backoff, so requests (health checks included) cannot run a failing setup, and
   * write its change set and audit entry, more than once per backoff.
   */
  const readyAttempt = retrying(
    () =>
      raw().then(async (s) => {
        await keysReady; // a malformed ENID_RECORDS_KEY stops the app here, with what to fix
        await setupOnce(s, () => setup(s));
        return s;
      }),
    "setting up the site",
  );
  const ensureReady = (): Promise<void> => readyAttempt().then(() => undefined);
  // The first attempt starts now, except on the default dev store, where it starts with the first
  // request (or the first read of `ready`): next dev also loads the app in short-lived workers that
  // serve nothing, and they must not lock the store's file. Hosts and tests may await it.
  // Unawaited, it must not crash the process.
  let first: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    if (!first) {
      first = ensureReady();
      first.catch(() => undefined);
    }
    return first;
  };
  const onDevFile = !options.storage;
  if (!onDevFile) void ready();
  async function setup(s: AppStorage): Promise<void> {
    // Connectors in production keep their writes in the database: refuse to start without it.
    if (production && options.connectors?.length && typeof (s as Partial<BackendOperationStore>).insertBackendOperation !== "function")
      throw new Error("createEnidApp connectors: this storage keeps no backend operations. Use the Postgres adapter (postgresAdapter).");
    const live = await s.getPublishedVersion(projectId, "production");
    if (live) {
      // With an initialGraph, a site whose live version is still the empty first one (a seed that was
      // refused, or a start that stopped before publishing) is seeded now. A site with content never is.
      if (!options.initialGraph || options.seed === false) return;
      if ((await s.listNodes(projectId, live, NodeType.options)).length) return;
    } else {
      const b = (s as Bootstrappable).bootstrap;
      if (!b) throw new Error(`Project ${projectId} has no published version. Bootstrap it first (the Postgres adapter's bootstrap).`);
      await b.call(s, projectId);
    }
    if (options.seed === false) return;
    const initial = options.initialGraph?.();
    const ops = Object.entries(initial ?? WELCOME).map(([nodeId, n]) => ({
      op: "createNode" as const,
      nodeId,
      type: n.type,
      data: n.data,
    }));
    const proposed = await changeSets.propose({ projectId, intent: initial ? "The site's first content" : "Welcome page", ops }, SYSTEM);
    if (initial && proposed.status !== "approved")
      throw new PermanentFailure(
        `createEnidApp initialGraph does not validate (${proposed.status}). ${proposed.findings
          .filter((f) => f.level !== "warning")
          .map((f) => f.message)
          .join(" ")} Fix the graph, then start the app again.`,
      );
    if (proposed.status === "approved") await changeSets.publish(projectId, proposed.id, "production");
  }
  // Pages and handlers read through this one, so each request waits for the setup above.
  const readyStorage = lazy(readyAttempt);
  /** For /_enid/health: connected and set up, waiting at most HEALTH_WAIT_MS for an attempt in progress. */
  const healthy = (): Promise<boolean> =>
    new Promise((done) => {
      const timer = setTimeout(() => done(false), HEALTH_WAIT_MS);
      ensureReady()
        .then(
          () => done(true),
          () => done(false),
        )
        .finally(() => clearTimeout(timer));
    });

  // Forms (M3-2, M3-3): records, their delivery jobs, and drafts go to the storage when it
  // stores them (the dev store and the Postgres adapter do). Otherwise drafts stay in this
  // process's memory and submissions are refused with what to do, never lost silently.
  // Personal fields and draft answers are sealed with the records key before they get there.
  const keys: KeyProvider = {
    async current() {
      const k = await keysReady;
      if (!k) throw new KeyError("No records key. Set ENID_RECORDS_KEY to 32 random bytes in base64 (openssl rand -base64 32).");
      return k.current();
    },
    byId: async (id) => (await keysReady)?.byId(id) ?? null,
  };
  const fallbackDrafts = memoryDrafts();
  const draftsOf = (s: AppStorage): DraftStore =>
    typeof (s as Partial<DraftStore>).getDraft === "function" ? (s as unknown as DraftStore) : fallbackDrafts;
  const recordsOf = async (): Promise<RecordStore> => {
    const s = (await raw()) as Partial<RecordStore>;
    return typeof s.insertRecord === "function" ? (s as RecordStore) : unavailableRecords;
  };
  const records: RecordStore = {
    insertRecord: async (r: NewRecord) => {
      const stored = await (await recordsOf()).insertRecord(r);
      // Installs that subscribe to record.created (M4-15): the run is tainted, and gets no words.
      await events.emit("record.created");
      return stored;
    },
    listRecords: async (project, query): Promise<StoredRecord[]> => (await recordsOf()).listRecords(project, query),
    getRecord: async (project, id) => (await recordsOf()).getRecord(project, id),
    updateRecord: async (project, id, match, change) => {
      const s = await recordsOf();
      if (typeof s.updateRecord !== "function")
        throw new Error(
          "This storage cannot change records. Use a storage that implements it: the Postgres adapter or the dev store of this release.",
        );
      return s.updateRecord(project, id, match, change);
    },
    archiveRecord: async (project, id, match) => {
      const s = await recordsOf();
      if (typeof s.archiveRecord !== "function")
        throw new Error(
          "This storage cannot archive records. Use a storage that implements it: the Postgres adapter or the dev store of this release.",
        );
      return s.archiveRecord(project, id, match);
    },
  };
  const drafts = sealedDrafts(
    {
      getDraft: async (project, id) => draftsOf(await raw()).getDraft(project, id),
      putDraft: async (draft) => draftsOf(await raw()).putDraft(draft),
      deleteDraft: async (project, id) => draftsOf(await raw()).deleteDraft(project, id),
    },
    keys,
  );

  // Deliveries (M3-3): the jobs each collection's records get, and the worker that delivers them.
  const deliveries = options.deliveries ?? {};
  for (const [kind, d] of Object.entries(deliveries)) {
    if (!JOB_KIND.test(kind))
      throw new Error(`Delivery kind "${kind}" is not valid: use lowercase letters, digits, ".", "_" and "-", starting with a letter.`);
    const framework = kind === DIGEST_JOB || kind === URGENT_JOB;
    if (kind.startsWith("enid.") && !framework)
      throw new Error(`Delivery kind "${kind}" uses the enid. prefix, which is the framework's own (enid.digest, enid.urgent). Rename it.`);
    if (framework && d.collections.length)
      throw new Error(`Delivery "${kind}" carries the digest or urgent notices, not records: give it collections: [].`);
    if (!framework && !d.collections.length)
      throw new Error(`Delivery "${kind}" lists no collections. Name the collections whose records it delivers.`);
  }
  // What needs the owner is emailed by default (R2-3): the app's own handlers come first.
  const mail = ownerMail(
    {
      mailer: options.mailer,
      to: notifyAddresses(options.notifyEmail ?? env().ENID_NOTIFY_EMAIL),
      base: resource,
      ...(options.clock ? { now: options.clock } : {}),
    },
    [DIGEST_JOB, URGENT_JOB].filter((kind) => Object.hasOwn(deliveries, kind)),
  );
  const jobsFor = (collection: string) =>
    Object.entries(deliveries)
      .filter(([, d]) => d.collections.includes(collection))
      .map(([kind]) => kind);
  const outboxOf = async (): Promise<OutboxStore> => {
    const s = (await raw()) as Partial<OutboxStore>;
    if (typeof s.claimJobs !== "function") throw new Error("This storage has no outbox. Use the Postgres adapter or the dev store.");
    if (typeof s.startJob !== "function")
      throw new Error("This storage's outbox has no startJob. Add it (see OutboxStore in @enidjs/core), or use the Postgres adapter.");
    return s as OutboxStore;
  };
  const outbox: OutboxStore = {
    claimJobs: async (project, query) => (await outboxOf()).claimJobs(project, query),
    startJob: async (project, claimed, leaseMs) => (await outboxOf()).startJob(project, claimed, leaseMs),
    completeJob: async (project, id, attempt) => (await outboxOf()).completeJob(project, id, attempt),
    failJob: async (project, id, attempt, outcome) => (await outboxOf()).failJob(project, id, attempt, outcome),
    listJobs: async (project, query) => (await outboxOf()).listJobs(project, query),
    retryJob: async (project, id) => (await outboxOf()).retryJob(project, id),
    enqueue: async (project, kind, payload) => (await outboxOf()).enqueue(project, kind, payload),
  };
  // Outbound requests (M3-9): app code calls out only through the guard; secrets stay in the broker.
  const secrets = envSecretBroker(secretDeclarations, (name) => env()[name]);
  const guard = options.egress
    ? egressGuard({
        projectId,
        allow,
        resolve: nodeResolve,
        transport: nodeTransport(),
        secrets,
        audit,
        refuseHosts: siteModels?.providerHosts ?? [],
      })
    : null;
  const appFetch = (meter: Meter) => (guard ? guard.fetchFor(APP_CALLER, { meter }) : noEgress);
  // Models (M4-1): the gateway has its own guard and key; app code is never given it.
  const gateway = buildModelGateway({
    projectId,
    env,
    resolve: nodeResolve,
    transport: nodeTransport(),
    audit,
    ...(siteModels ? { models: siteModels } : {}),
    ...(options.modelTransport ? { modelTransport: options.modelTransport } : {}),
  });
  // Budgets (M3-10): limits are the owner's, read from storage on every run.
  const budgetsOf = async (): Promise<BudgetStore> => {
    const s = (await raw()) as Partial<BudgetStore>;
    if (typeof s.spend !== "function") throw new Error("This storage keeps no budgets. Use the Postgres adapter or the dev store.");
    return s as BudgetStore;
  };
  const budgets: BudgetStore = {
    spend: async (project, scopes, usd) => (await budgetsOf()).spend(project, scopes, usd),
    budgetLimits: async (project) => (await budgetsOf()).budgetLimits(project),
    budgetPeriods: async (project) => (await budgetsOf()).budgetPeriods(project),
    setBudgetLimit: async (project, limit, userId) => (await budgetsOf()).setBudgetLimit(project, limit, userId),
    // Reserve, then refund (M4-1): a store without them refuses model calls (the meter says so).
    reserve: async (project, scopes, usd) => {
      const s = await budgetsOf();
      if (!s.reserve)
        throw new BudgetStoppedError(
          "budget_stopped: this storage cannot reserve budgets, so no model call runs. Use the Postgres adapter or the dev store.",
          "project",
        );
      return s.reserve(project, scopes, usd);
    },
    settle: async (project, reservation, usd) => {
      const s = await budgetsOf();
      if (!s.settle)
        throw new BudgetStoppedError(
          "budget_stopped: this storage cannot settle budget reservations. Use the Postgres adapter or the dev store.",
          "project",
        );
      return s.settle(project, reservation, usd);
    },
  };
  const review = modelReview({
    gateway,
    budget: (reviewId) => meter({ projectId, scope: REVIEW_SCOPE, runId: reviewId, budgets, ledger, prices }),
  });
  const ledger: CostLedger = {
    recordCost: async (entry) => {
      const s = (await raw()) as Partial<CostLedger>;
      if (typeof s.recordCost !== "function")
        throw new Error("This storage has no cost ledger. Use the Postgres adapter or the dev store.");
      await s.recordCost(entry);
    },
  };
  const worker = outboxWorker({
    outbox,
    records,
    keys,
    fetch: appFetch,
    redact: secrets.redact,
    budgets,
    ledger,
    prices,
    ...(options.clock ? { now: options.clock } : {}),
    sites: () => links.sites({ actor: { type: "system", id: "system:delivery" } }),
    handlers: {
      ...mail.handlers,
      [PASS_ON_JOB]: passOnDelivery((name) => switches.collection(name)),
      ...Object.fromEntries(Object.entries(deliveries).map(([kind, d]) => [kind, d.deliver])),
    },
  });

  // Due work (M3-8): the outbox and the app's schedules, on every tick.
  const taskRunsOf = async (): Promise<TaskRunStore> => {
    const s = (await raw()) as Partial<TaskRunStore>;
    if (typeof s.claimTaskSlot !== "function")
      throw new Error("This storage does not record scheduled runs. Use the Postgres adapter or the dev store.");
    return s as TaskRunStore;
  };
  const taskRuns: TaskRunStore = {
    claimTaskSlot: async (project, task, slot, claim) => (await taskRunsOf()).claimTaskSlot(project, task, slot, claim),
    finishTaskRun: async (project, task, slot, outcome) => (await taskRunsOf()).finishTaskRun(project, task, slot, outcome),
    listTaskRuns: async (project, limit, status) => (await taskRunsOf()).listTaskRuns(project, limit, status),
    decideTaskRun: async (project, runId, decision, userId) => (await taskRunsOf()).decideTaskRun(project, runId, decision, userId),
    startApprovedRuns: async (project, task) => (await taskRunsOf()).startApprovedRuns(project, task),
  };
  // The API Monitor and the SEO scanner (M3-11): deterministic, zero tokens, on built-in schedules.
  const metricsOf = async (): Promise<ActionMetricsStore & MonitorStore> => {
    const s = (await raw()) as Partial<ActionMetricsStore & MonitorStore>;
    if (typeof s.recordActionCall !== "function" || typeof s.saveMonitorRun !== "function")
      throw new Error("This storage keeps no telemetry or monitor runs. Use the Postgres adapter or the dev store.");
    return s as ActionMetricsStore & MonitorStore;
  };
  const metrics: ActionMetricsStore = {
    recordActionCall: async (project, action, at, call) => (await metricsOf()).recordActionCall(project, action, at, call),
    actionMetrics: async (project, hours) => (await metricsOf()).actionMetrics(project, hours),
  };
  const monitorRuns: MonitorStore = {
    saveMonitorRun: async (project, run) => (await metricsOf()).saveMonitorRun(project, run),
    listMonitorRuns: async (project, limit, source) => (await metricsOf()).listMonitorRuns(project, limit, source),
  };
  const forms = formService({
    storage: readyStorage,
    records,
    drafts,
    control: readyStorage,
    keys,
    jobsFor,
    passesTo: (site) => links.passesTo(site),
  });
  const monitor = apiMonitor({
    projectId,
    storage: readyStorage,
    registry,
    provides,
    forms,
    actions,
    metrics,
    pages: pageProbe(registry, sitePolicy),
    runs: monitorRuns,
  });
  const seoScan = seoScanner({ projectId, storage: readyStorage, runs: monitorRuns });
  /** A budget kept an agent from asking its model: the owner is told at once, with when it tries again (R2-4). */
  const onBudgetStop = (stop: { runId: string; agent: string; retryAt?: string }) =>
    notify({
      kind: "budget_stopped",
      summary: stop.retryAt
        ? `Run ${stop.runId} of ${stop.agent} waits: its budget is used up. It tries again at ${stop.retryAt}.`
        : `Run ${stop.runId} of ${stop.agent} was stopped by its budget.`,
      runId: stop.runId,
      agent: stop.agent,
    });
  // The SEO Manager (M4-3): built-in, runs only when installed, proposes as its own run.
  const seoMgr = seoManager({
    projectId,
    storage: readyStorage,
    changeSets: {
      propose: (input, by) => apiChangeSets.propose(input, by),
      listAgentChanges: (p, since, limit) => readyStorage.listAgentChanges(p, since, limit),
    },
    runs: runStore,
    installContext: (node, c) => installContext({ installs, autonomy: autonomyStore }, projectId, node, SEO_MANAGER.id, c),
    agentSwitch: runStore,
    control: readyStorage,
    gateway,
    budget: (runId) => meter({ projectId, scope: `agent:${SEO_MANAGER.id}`, runId, budgets, ledger, prices }),
    memory: memoryStore,
    onBudgetStop,
    ...(options.clock ? { now: options.clock } : {}),
  });
  // The API Maintenance agent (M4-13): built-in, runs only when installed, after each monitor run.
  const casesOf = async (): Promise<MaintenanceStore> => {
    const s = (await raw()) as Partial<MaintenanceStore>;
    if (typeof s.createMaintenanceCase !== "function")
      throw new Error("This storage keeps no maintenance cases. Use the Postgres adapter or the dev store.");
    return s as MaintenanceStore;
  };
  const maintenanceCases: MaintenanceStore = {
    createMaintenanceCase: async (c) => (await casesOf()).createMaintenanceCase(c),
    getMaintenanceCase: async (p, id) => (await casesOf()).getMaintenanceCase(p, id),
    listMaintenanceCases: async (p, limit) => (await casesOf()).listMaintenanceCases(p, limit),
    maintenanceKeys: async (p, keys) => (await casesOf()).maintenanceKeys(p, keys),
    decideMaintenanceCase: async (p, id, to) => (await casesOf()).decideMaintenanceCase(p, id, to),
  };
  const maintenance = apiMaintenance({
    projectId,
    storage: readyStorage,
    history: readyStorage,
    changeSets: {
      propose: (input, by) => apiChangeSets.propose(input, by),
      getChangeSet: (p, id) => readyStorage.getChangeSet(p, id),
      listAgentChanges: (p, since, limit) => readyStorage.listAgentChanges(p, since, limit),
    },
    monitorRuns,
    watches: watchStore,
    cases: maintenanceCases,
    runs: runStore,
    policy,
    audit: audit0,
    agentSwitch: runStore,
    control: readyStorage,
    probe: regressionProbe({ projectId, storage: readyStorage, registry, provides, forms, pages: pageProbe(registry, sitePolicy) }),
    actions,
    code: options.codeChanges ?? null,
    gateway,
    budget: (runId) => meter({ projectId, scope: `agent:${API_MAINTENANCE.id}`, runId, budgets, ledger, prices }),
    onBudgetStop,
    ...(options.clock ? { now: options.clock } : {}),
  });
  // One version service: the site's rollbacks and the watch's. A rollback marks the change set
  // rolled_back and demotes its agent's class.
  const versions = versionService({
    storage: readyStorage,
    history: readyStorage,
    policy,
    registry,
    provides,
    changeSets: readyStorage,
    onRolledBack: async (cs, _breach, by) => {
      await autonomy.demote(projectId, cs, "rolled_back");
      await learning.rolledBack(cs);
      await events.emit("change.rolled_back", {
        ...(cs.ops[0] && "nodeId" in cs.ops[0] ? { subject: cs.ops[0].nodeId } : {}),
        by,
        tainted: cs.tainted === true,
      });
    },
    // A rollback by anyone but the watch stops the watches it replaced, so a version put back
    // live by hand is never rolled back from under them.
    onMoved: async ({ env, to, by }) => void (by.type === WATCH_ACTOR.type && by.id === WATCH_ACTOR.id ? 0 : await watch.stop(env, to)),
  });
  // The weekly report (M3-12): built every Monday from the stores, kept as it was.
  const reportsOf = async (): Promise<ReportSources & ReportStore> => {
    const s = (await raw()) as Partial<ReportSources & ReportStore>;
    if (typeof s.publishEvents !== "function" || typeof s.saveReport !== "function")
      throw new Error("This storage keeps no weekly reports. Use the Postgres adapter or the dev store.");
    return s as ReportSources & ReportStore;
  };
  const reportStore: ReportSources & ReportStore = {
    publishEvents: async (p, from, to) => (await reportsOf()).publishEvents(p, from, to),
    recordCounts: async (p, from, to) => (await reportsOf()).recordCounts(p, from, to),
    costTotals: async (p, from, to) => (await reportsOf()).costTotals(p, from, to),
    monitorRunsBetween: async (p, from, to) => (await reportsOf()).monitorRunsBetween(p, from, to),
    actionMetricsBetween: async (p, from, to) => (await reportsOf()).actionMetricsBetween(p, from, to),
    saveReport: async (p, report) => (await reportsOf()).saveReport(p, report),
    getReport: async (p, week) => (await reportsOf()).getReport(p, week),
    listReports: async (p, limit) => (await reportsOf()).listReports(p, limit),
  };
  // The daily digest and urgent notices (M4-5): stored, and sent through the app's handlers.
  const digestsOf = async (): Promise<DigestStore> => {
    const s = (await raw()) as Partial<DigestStore>;
    if (typeof s.saveDigest !== "function") throw new Error("This storage keeps no digests. Use the Postgres adapter or the dev store.");
    return s as DigestStore;
  };
  const digestStore: DigestStore = {
    saveDigest: async (p, d) => (await digestsOf()).saveDigest(p, d),
    getDigest: async (p, day) => (await digestsOf()).getDigest(p, day),
    listDigests: async (p, limit) => (await digestsOf()).listDigests(p, limit),
  };
  // Connectors (Track B1): calls through decide() and the guard; writes wait on the approvals page.
  const backendOf = async (): Promise<BackendOperationStore> => {
    const s = (await raw()) as Partial<BackendOperationStore>;
    if (typeof s.insertBackendOperation === "function") return s as BackendOperationStore;
    if (production) throw new Error("This storage keeps no backend operations, which connectors need. Use the Postgres adapter.");
    // Development: one store per storage in this process, shared by every route bundle's app.
    const shared = ((globalThis as { __enidBackendOps?: WeakMap<object, BackendOperationStore> }).__enidBackendOps ??= new WeakMap());
    let mem = shared.get(s);
    if (!mem) shared.set(s, (mem = memoryBackendOperations()));
    return mem;
  };
  const backendStore: BackendOperationStore = {
    insertBackendOperation: async (op, allowance) => (await backendOf()).insertBackendOperation(op, allowance),
    appendBackendStep: async (p, step) => (await backendOf()).appendBackendStep(p, step),
    getBackendOperation: async (p, id) => (await backendOf()).getBackendOperation(p, id),
    listBackendOperations: async (p, query) => (await backendOf()).listBackendOperations(p, query),
    allowanceUse: async (p, agent, connector, operation, since, dayStart) =>
      (await backendOf()).allowanceUse(p, agent, connector, operation, since, dayStart),
  };
  const connectors: ConnectorOperations | null =
    options.connectors?.length && guard
      ? connectorOperations({
          connectors: options.connectors,
          store: backendStore,
          guard,
          policy,
          audit,
          keys,
          ...(options.clock ? { now: options.clock } : {}),
        })
      : null;
  // What needs the owner (R2-3), read from the stores each time: the page, the API, and the digest.
  const needs = needsService({
    projectId,
    changeSets: readyStorage,
    runs: runStore,
    watches: watchStore,
    cases: maintenanceCases,
    monitorRuns,
    outbox,
    ...(connectors ? { backend: backendStore } : {}),
    links: {
      // A storage that keeps no connections has nobody asking.
      siteLinks: (p, at) =>
        linkStore.siteLinks(p, at).catch((e: unknown) => {
          if (e instanceof LinkError) return [];
          throw e;
        }),
    },
    delivery: mail.delivery,
    policy,
    ...(options.clock ? { now: options.clock } : {}),
  });
  const digest = digestService({
    projectId,
    changeSets: readyStorage,
    digests: digestStore,
    outbox,
    // With no email and no enid.digest handler the digest is only stored, to read on the page and the API.
    deliver: mail.delivery.digest,
    needs: needs.build,
    levels: (since) => autonomy.changesSince(projectId, since),
    ...(connectors ? { backend: backendStore } : {}),
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    ...(options.clock ? { now: options.clock } : {}),
  });
  const notify = (n: Omit<UrgentNotice, "at">) => digest.urgent(n);
  // The post-publish watch (M4-6): zero-token probes of what an agent's change touched.
  const watch = watchService({
    projectId,
    watches: watchStore,
    changeSets: readyStorage,
    storage: readyStorage,
    probe: watchProbe({ projectId, storage: readyStorage, forms, pages: pageProbe(registry, sitePolicy) }),
    metrics,
    rollback: (env, to, o) => versions.rollback(projectId, env, to, WATCH_ACTOR, o),
    notify,
    autonomy: {
      kept: async (cs) => {
        await autonomy.kept(projectId, cs);
        await learning.kept(cs);
      },
      demote: async (cs) => void (await autonomy.demote(projectId, cs, "rolled_back")),
    },
    ...(options.watchPeople ? { watchPeople: true } : {}),
    ...(options.clock ? { now: options.clock } : {}),
  });
  // The front door (M3-13): what outside agents read, and every visit, when the storage keeps them.
  const visitsOf = async (): Promise<VisitStore | null> => {
    const s = (await raw()) as Partial<VisitStore>;
    return typeof s.recordVisit === "function" && typeof s.visitStats === "function" ? (s as VisitStore) : null;
  };
  const visits: VisitStore = {
    recordVisit: async (p, v) => (await visitsOf())?.recordVisit(p, v),
    visitStats: async (p, from, to) => {
      const s = await visitsOf();
      if (!s) throw new Error("This storage keeps no front-door visits.");
      return s.visitStats(p, from, to);
    },
  };
  // The site's own keys (M4-8), with which it signs its requests to other sites.
  const siteKeys = appSiteKeys({
    projectId,
    storage: readyAttempt,
    env: env(),
    production,
    ephemeral: !options.storage && !production,
    control: storage,
    policy,
    audit,
    ...(options.clock ? { now: options.clock } : {}),
  });
  // The shared formats over this site's own collections (M4-10). The owner's switches say which are
  // offered, and of which collection, at every call; the app can name one too. Connected sites call
  // them, and nobody else: they are not among the app's own actions.
  const readyMade = [
    { id: sharedActionId("network/lead@1"), named: options.links?.referrals },
    { id: sharedActionId("network/availability@1"), named: options.links?.availability },
  ];
  const replaced = new Set(readyMade.filter((r) => !r.named && actions.some((a) => a.id === r.id)).map((r) => r.id));
  const switches = sharing({
    projectId,
    environment: options.env ?? "production",
    storage: readyStorage,
    ...(options.links ? { code: options.links } : {}),
    replaced,
  });
  const shared: SharedActionDeps = {
    projectId,
    environment: options.env ?? "production",
    storage: readyStorage,
    records,
    keys,
    jobsFor,
    ...(options.clock ? { now: options.clock } : {}),
  };
  const linkedActions = [
    ...actions,
    ...[referralAction(shared, () => switches.referrals()), availabilityAction(shared, () => switches.availability())].filter(
      (a) => !replaced.has(a.id),
    ),
  ];
  // Connections with other sites (M4-9): their signed messages, and the owner's say over them.
  const { service: links, store: linkStore } = appLinks({
    projectId,
    site: resource,
    name: seo?.success ? (seo.data.siteName ?? null) : null,
    storage: readyAttempt,
    production,
    actions: linkedActions,
    isOn: (id) => switches.isOn(id),
    records,
    keys,
    sign: siteKeys.sign,
    network: {
      ...(options.siteNetwork ?? { resolve: nodeResolve, transport: nodeTransport() }),
      refuseHosts: siteModels?.providerHosts ?? [],
    },
    control: storage,
    policy,
    audit,
    ...(options.links?.sameOrganization ? { sameOrganization: options.links.sameOrganization } : {}),
    ...(options.clock ? { now: options.clock } : {}),
  });
  const door = makeFrontDoor({
    projectId,
    storage: readyStorage,
    env: options.env ?? "production",
    base: () => resource,
    identity: {
      ...(seo?.success && seo.data.siteName ? { name: seo.data.siteName } : {}),
      ...(seo?.success && seo.data.defaultDescription ? { description: seo.data.defaultDescription } : {}),
    },
    publicActions: () => actions.filter((a) => a.expose === "anonymous").map((a) => ({ id: a.id, description: a.description })),
    visits,
    signs: async () => siteDomain(resource) !== null && (await siteKeys.ready()),
  });
  const reporter = weeklyReporter({
    projectId,
    sources: reportStore,
    store: reportStore,
    changeSets: readyStorage,
    budgets,
    actions,
    visits: { visitStats: async (p, from, to) => ((await visitsOf()) ? visits.visitStats(p, from, to) : null) },
  });
  const recordsSvc = recordsService({ records, outbox, keys, policy, audit, ...(customerEmail ? { customerEmail } : {}) });
  // A signed-in visitor's own records (Track A): pages (list@1, record@1, record forms) and the
  // records.create / update / archive actions, decided per collection rule through decide().
  const appRecords = appRecordsService({ records, storage: readyStorage, policy, audit, keys });
  // An agent's schedule triggers start runs of its installs (M4-2); every tick resumes due runs.
  // Built after the change-set service (below), which its tools propose through.
  let agentRuns: AgentRunner | null = null;
  const agentTasks: Record<string, ScheduledTask> = {};
  for (const m of manifests.values())
    m.triggers.forEach((t, i) => {
      if (t.type !== "schedule") return;
      agentTasks[`agent.${m.id}${i ? `.${i}` : ""}`] = {
        cron: t.cron,
        run: async ({ slot }) => {
          if (!agentRuns) return; // no model configured: nothing to run
          const live = await readyStorage.getPublishedVersion(projectId, "production");
          for (const n of live ? await readyStorage.listNodes(projectId, live, ["agent"]) : []) {
            const parsed = AgentInstall.safeParse(n.data);
            if (!parsed.success || parsed.data.agent !== `${m.id}@${m.version}`) continue;
            await agentRuns.start(
              n.id,
              { type: "schedule", task: `Your scheduled run (${t.cron}).` },
              `schedule:${n.id}:${slot.toISOString()}`,
            );
          }
        },
      };
    });
  // Site events (M4-15): each starts one run per subscribing install per window. The SEO Manager
  // is driven by the framework: its event runs wait for this process's next tick.
  const seoEvents = new Map<string, { agentNode: string; event: { name: "change.published" | "change.rolled_back"; id: string } }>();
  const events = agentEvents({
    projectId,
    // The storage itself, not readyStorage: the first publish happens during setup, and an event
    // then must not wait for the setup it is part of.
    agentNodes: async () => {
      const live = await storage.getPublishedVersion(projectId, "production");
      return live ? storage.listNodes(projectId, live, ["agent"]) : [];
    },
    start: async (node, trigger, key) =>
      agentRuns ? agentRuns.start(node, trigger as Parameters<AgentRunner["start"]>[1], key) : { id: "", created: false },
    direct: Object.fromEntries(
      [...SEO_MANAGER_REFS].map((ref) => [
        ref,
        (agentNode, event) => {
          if ((event.name === "change.published" || event.name === "change.rolled_back") && seoEvents.size < 64)
            seoEvents.set(`${agentNode}|${event.id}`, { agentNode, event: { name: event.name, id: event.id } });
        },
      ]),
    ),
    // The hourly cap counts event runs in the store, across processes, when the store can.
    ...(typeof runStore.countEventRuns === "function"
      ? {
          eventRunsSince: (node: string, since: Date) =>
            (runStore.countEventRuns as NonNullable<RunStore["countEventRuns"]>).call(runStore, projectId, node, since),
        }
      : {}),
    ...(options.clock ? { now: options.clock } : {}),
  });
  const fixes = searchFixes({
    projectId,
    storage: readyStorage,
    changeSets: readyStorage,
    publish: (p, id, to) => apiChangeSets.publish(p, id, to),
    watches: watchStore,
    agentSwitch: runStore,
    control: readyStorage,
    audit: audit0,
    ...(options.clock ? { now: options.clock } : {}),
  });
  let lastFailing = "";
  const work = makeExecutor({
    projectId,
    ...(options.clock ? { now: options.clock } : {}),
    runs: taskRuns,
    outbox: worker,
    tasks: {
      ...schedules,
      ...agentTasks,
      // The monitor, then (when it is installed) the API Maintenance agent: zero tokens with no new regression.
      "enid.monitor": {
        cron: "*/15 * * * *",
        timeoutMs: 120_000,
        run: async () => {
          const checked = await monitor.run();
          // probe.failed (M4-15): when what fails changes, not on every run while it stays broken.
          const failing = checked.results
            .filter((r) => !r.ok)
            .map((r) => r.target)
            .sort()
            .join("|");
          if (failing && failing !== lastFailing) await events.emit("probe.failed");
          lastFailing = failing;
          await maintenance.run();
          // The SEO Manager's next try, when its model could not be asked (R2-4): one read when nothing waits.
          await seoMgr.retry();
        },
      },
      // The scan, then (when it is installed) the SEO Manager's proposals: zero tokens on a day with nothing new.
      "enid.seo": {
        cron: "0 6 * * *",
        timeoutMs: 120_000,
        run: async () => {
          await seoScan.run();
          await seoMgr.run();
        },
      },
      "enid.report": { cron: "0 7 * * 1", timeoutMs: 120_000, run: async () => void (await reporter.buildAndStore()) },
      // Every hour; it builds and sends once, when the site's clock reaches 08:00.
      "enid.digest": { cron: "0 * * * *", timeoutMs: 60_000, run: async () => void (await digest.tick()) },
      // Every minute: the watch's checks at 1, 5, and 15 minutes after an agent's publish. Then the
      // next search fix goes live, for an agent whose owner allowed it (R2-1). The watch comes first:
      // if it cannot run, nothing is published.
      "enid.watch": {
        cron: "* * * * *",
        timeoutMs: 50_000,
        run: async () => {
          await watch.tick();
          await fixes.tick();
        },
      },
    },
    fetch: appFetch,
    redact: secrets.redact,
    budgets,
    ledger,
    prices,
  });
  const tick = async () => {
    await ensureReady();
    const done = await work.tick();
    // The SEO Manager's event runs: one per install per event window, idempotent by its key.
    for (const [k, e] of [...seoEvents]) {
      seoEvents.delete(k);
      await seoMgr.run(e).catch(() => null);
    }
    await agentRuns?.tick();
    return done;
  };
  // The inline executor: in development, this process ticks every 30 seconds (once per project,
  // across hot reloads). In production, use cron or enid worker against /_enid/tick.
  if (options.inline ?? !production) {
    const g = globalThis as { __enidInline?: Map<string, ReturnType<typeof setInterval>> };
    const timers = (g.__enidInline ??= new Map());
    clearInterval(timers.get(projectId));
    const timer = setInterval(() => {
      // A process that only loaded the app (see ready) leaves scheduled work to one that serves it.
      if (onDevFile && !devStoreOpened(devStoreFile)) return;
      tick().catch((e: unknown) => console.error(`enid: inline tick failed: ${e instanceof Error ? e.message : String(e)}`));
    }, 30_000);
    (timer as { unref?: () => void }).unref?.();
    timers.set(projectId, timer);
  }

  const tokens = tokenService({ tokens: storage, policy, control: storage, audience: resource, audit });
  // Sign-in for outside agents (R1-3). An agent's document about itself is at an address the agent
  // names, so it is read past the app's allowlist but through a guard of its own, made for that one
  // host: a public address only, pinned, https, no redirect, a small answer and no secret. It is
  // read only for a signed-in person who is connecting that agent (threat T-64).
  const signInOn = options.agentSignIn ?? true;
  const agents = agentSignIn({
    store: storage as AppStorage & AgentSignInStore,
    policy,
    control: storage,
    audience: resource,
    audit,
    available: async () => signInOn && typeof ((await raw()) as Partial<AgentSignInStore>).createSignInCode === "function",
    readDocument: async (project, url) => {
      const { hostname, port } = new URL(url);
      const guard = egressGuard({
        projectId: project,
        allow: [port ? `${hostname}:${port}` : hostname],
        resolve: options.documentNetwork?.resolve ?? nodeResolve,
        transport: options.documentNetwork?.transport ?? nodeTransport(),
        audit,
      });
      const r = await guard.fetchFor(AGENT_DOCUMENT_READER)({
        url,
        headers: { accept: "application/json" },
        redirects: 0,
        maxBytes: 16_384,
        timeoutMs: 5_000,
      });
      if (r.status !== 200) throw new Error(`it answered ${r.status}`);
      return r.text();
    },
  });
  // Only on Enid Auth with the owner secret (no sign-in of the host's): never next to a host's own sign-in.
  const owner = ownerOnly ? ownerSignIn({ secret: ownerSecret, tokens, audit }) : null;
  // The operator API's change sets, and actions' ctx.propose: one service, after the setup.
  const apiChangeSets = changeSetService({
    storage: readyStorage,
    changeSets: readyStorage,
    control: readyStorage,
    policy,
    registry,
    history: readyStorage,
    redirectHosts,
    embeds: sitePolicy.embeds ?? [],
    blobs,
    records: { getRecord: (project, id) => records.getRecord(project, id) },
    notify,
    ...changeSetHooks,
  });
  const site = createEnidSite({
    projectId,
    ...(options.pageTemplates ? { pageTemplates: options.pageTemplates } : {}),
    executor: { tick },
    ...(tickSecret ? { tickSecret } : {}),
    storage: readyStorage,
    health: healthy,
    baseUrl: resource,
    ...(options.clientAddress ? { clientAddress: options.clientAddress } : {}),
    ...(trustedProxies !== undefined ? { trustedProxies } : {}),
    ...(seo?.success ? { seo: seo.data } : {}),
    registry,
    provides,
    policy: sitePolicy,
    ...(options.env ? { env: options.env } : {}),
    auth,
    ...(devSignIn ? { devSignIn } : {}),
    // Preview is decided with the same policy as every service (token scopes, runs included).
    previewPolicy: policy,
    ...(previewSecret ? { previewSecret } : {}),
    // Preview decisions (audit 4): opened previews, and refusals bounded per minute.
    audit: audit0,
    ...(options.clock ? { now: () => (options.clock as () => Date)().getTime() } : {}),
    versions,
    autonomy,
    // Asking the Site Manager (M4-3): a run of the installed enid.site-manager, or a dry run.
    siteManager: siteManagerAsk({
      projectId,
      runner: () => agentRuns,
      runs: runStore,
      agentSwitch: runStore,
      storage: readyStorage,
      policy,
      audit,
    }),
    freeze: freezeService({ control: storage, policy, audit }),
    memory: memoryService({ memory: memoryStore, policy, audit, ...(options.clock ? { now: options.clock } : {}) }),
    agentSwitch: agentSwitchService({ control: runStore, policy, audit }),
    agents: agentListService({
      storage: readyStorage,
      manifests,
      modelConfigured: gateway !== null,
      agentSwitch: runStore,
      control: readyStorage,
      policy,
    }),
    tokens,
    agentSignIn: agents,
    ...(owner ? { owner } : {}),
    ...(makeEnid
      ? {
          enidAuth: {
            handle: async (request: Request, context: { address: string }) => ((await enidOn()) ? enidOf().handle(request, context) : null),
          },
        }
      : {}),
    changeSets: apiChangeSets,
    uploads: uploadService({ blobs, policy, control: readyStorage, audit, budgets, ledger, prices }),
    blobs,
    testimonials: records,
    graph: graphService({ storage: readyStorage, policy, control: readyStorage }),
    forms,
    deliver: () => worker.runDue(projectId),
    records: recordsSvc,
    appRecords,
    budgets: budgetService({ budgets, runs: taskRuns, policy, audit }),
    monitor: monitorService({ monitor, seo: seoScan, runs: monitorRuns, metrics, policy, audit }),
    maintenance: maintenanceService({ cases: maintenanceCases, policy, control: readyStorage, audit, code: options.codeChanges ?? null }),
    reports: reportService({ reporter, store: reportStore, policy }),
    digests: digestReader({ digests: digestStore, policy }),
    digestDelivered: mail.delivery.digest,
    needs,
    ...(connectors ? { connectors } : {}),
    ...(options.frontDoor === false ? {} : { frontDoor: door }),
    siteKeys,
    links,
    sharing: switches,
    actions: {
      // Actions propose through the API's change-set service, as their caller (ctx.propose).
      runner: actionRunner({
        projectId,
        actions: [...linkedActions, ...appRecordActions(appRecords)],
        policy,
        control: storage,
        idempotency: memoryIdempotencyStore(),
        audit,
        metrics,
        changeSets: apiChangeSets,
        recordAccess: recordActionAccess(appRecords, projectId),
        linkCover: links.cover,
        sites: links.sites,
      }),
      exposure: (id) => linkedActions.find((a) => a.id === id)?.expose,
    },
  });
  // The agent runner (M4-2), when a model is configured. Its tools are the app's actions and the
  // framework's reads, decided by the same policy; it proposes through the operator API's service.
  if (gateway) {
    const agentActions = actionRunner({
      projectId,
      actions: [
        ...actions,
        ...frameworkReads({
          records: recordsSvc,
          visits: { visitStats: (p, from, to) => visits.visitStats(p, from, to) },
          storage: readyStorage,
        }),
        // Connected sites (M4-10): which there are, and which times are free there.
        ...agentSiteActions(),
        // Memory (M4-15): offered to every run, refused unless the run's install has memory on.
        ...memoryActions({ memory: memoryStore, installOfRun, runs: runStore }),
      ],
      policy,
      control: storage,
      idempotency: memoryIdempotencyStore(),
      audit,
      metrics,
      changeSets: apiChangeSets,
      sites: links.sites,
      typedReads: SITE_TYPED_READS,
    });
    agentRuns = agentRunner({
      projectId,
      // The Site Manager plans at tier 4 (E15); everything else at the default tier.
      tierFor: (m) => (m.id === SITE_MANAGER.id ? 4 : undefined),
      runs: runStore,
      agentSwitch: runStore,
      installs,
      actions: agentActions,
      gateway,
      memory: memoryStore,
      // Phase 0: one tick starts runs for at most this long, so it never holds the web process.
      sliceMs: options.agentSliceMs ?? 45_000,
      budgetFor: (run, m) => meter({ projectId, scope: `agent:${m.id}`, runId: run.id, budgets, ledger, prices }),
      onBudgetStop,
      ...(options.clock ? { now: () => (options.clock as () => Date)().getTime() } : {}),
    });
  }
  const app = {
    ...site,
    /** Resolves once the storage is open and the site is set up. */
    get ready() {
      return ready();
    },
    resource,
    projectId,
    outbox: worker,
    tick,
    circuits: () => guard?.circuits() ?? [],
    /** The connector service (Track B1), when the app has connectors: call, approve, reject, list. */
    connectors,
    /** Asks the sites this one is connected with, from your own code (M4-10): list, call, and use. */
    sites: links.sites({ actor: { type: "system", id: "system:app" } }),
  };
  registerModelGateway(app, gateway);
  registerAgentRunner(app, agentRuns);
  return app;
}

export type EnidApp = ReturnType<typeof createEnidApp>;
